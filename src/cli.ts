import { createGeminiClient, resolveGeminiProviderConfig } from './ai/provider-config';
import { ModeratorAgent } from './ai/moderator-agent';
import { createPointInTimeMemoryView, MemoryStore } from './domain/memory-store';
import { resolveDataDir, resolveDataPath } from './domain/data-dir';
import { WhatsAppSocketClient } from './transport/whatsapp-socket';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatDoctorReport, runDoctor, verifyBaileysPatch } from './doctor';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { McpClientManager } from './mcp/client-manager';
import { collectSchemaStatus, formatSchemaStatus } from './persistence/sqlite/db-status';
import { DATA_DIRECTORIES } from './persistence/sqlite/data-files';

resolveRuntimeDatastore();

const [command, ...args] = process.argv.slice(2);

function runGcloud(gcloudArgs: string[]) {
  const proc = Bun.spawn(['gcloud', ...gcloudArgs], { stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL' });
  return Promise.all([Bun.readableStreamToText(proc.stdout), proc.exited]);
}

/** The runtime's resolved provider; an invalid value is passed through so `doctor` reports it instead of crashing. */
function doctorModelProvider(): string | undefined {
  try {
    return resolveGeminiProviderConfig(process.env).provider;
  } catch {
    return process.env.GEMINI_PROVIDER;
  }
}

async function doctor(flags: string[]) {
  console.log('🔍 [Fable Agentic WhatsApp Doctor] Diagnosing environment...\n');
  const preflightOnly = flags.includes('--preflight');
  const dataDir = resolveDataDir();
  const report = await runDoctor({
    bunVersion: Bun.version,
    // WA-AUDIT-01: probe the same credential the runtime resolves, never a forced provider.
    env: { ...process.env, GEMINI_PROVIDER: doctorModelProvider() },
    openStorage: () => new MemoryStore({ dataDir }).listChats().length,
    // WA-011: prove a write commits instead of trusting a stats read.
    testStorageWrite: () => new MemoryStore({ dataDir }).verifyWriteCommit(),
    baileysPatched: () => {
      try {
        const content = readFileSync('./node_modules/@whiskeysockets/baileys/lib/Utils/validate-connection.js', 'utf8');
        return verifyBaileysPatch(content);
      } catch {
        return false;
      }
    },
    // WA-011: key presence is not validity; list models with the key, bounded.
    verifyModelKey: async () => {
      const key = process.env.GEMINI_API_KEY;
      if (!key) return false;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=1`, {
        signal: AbortSignal.timeout(8000)
      });
      return res.status === 200;
    },
    uiBuilt: () => existsSync('./ui/dist/index.html'),
    gcloudAuthenticated: async () => {
      // Same path GeminiClient uses: active gcloud account token plus a project. Bounded so a stuck helper cannot hang the doctor.
      const [token, tokenExit] = await runGcloud(['auth', 'print-access-token', ...(process.env.GOOGLE_CLOUD_ACCOUNT?.trim() ? ['--account',process.env.GOOGLE_CLOUD_ACCOUNT.trim()] : [])]);
      if (tokenExit !== 0 || token.trim().length < 20) throw new Error('gcloud could not print an access token (or timed out)');
      if (process.env.GOOGLE_CLOUD_PROJECT) return true;
      const [project] = await runGcloud(['config', 'get-value', 'project']);
      if (!project.trim()) throw new Error('no Google Cloud project is set');
      return true;
    },
    sessionPaired: () => {
      try {
        const creds = JSON.parse(readFileSync(join(dataDir, DATA_DIRECTORIES.session.dir, 'creds.json'), 'utf8'));
        return creds?.registered === true;
      } catch { return false; }
    },
    checkExternalMcp: async () => {
      const mcp = new McpClientManager();
      try {
        await mcp.initialize();
        return mcp.getHealthReport();
      } finally {
        await mcp.shutdown();
      }
    }
  }, { preflightOnly, strict: flags.includes('--strict') });
  console.log(formatDoctorReport(report, { preflightOnly }));
  process.exitCode = report.exitCode;
}

function parseAsOfFlag(raw: string): number {
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  throw new Error(`Invalid --as-of timestamp: ${raw}`);
}

async function simulate(rawArgs: string[]) {
  let chatId = 'test_user@s.whatsapp.net';
  let asOfTimestamp: number | undefined;
  const textParts: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (!arg) continue;
    const next = rawArgs[i + 1];
    if (arg === '--chat' && next) {
      chatId = next;
      i += 1;
    } else if (arg === '--as-of' && next) {
      asOfTimestamp = parseAsOfFlag(next);
      i += 1;
    } else {
      textParts.push(arg);
    }
  }
  const text = textParts.join(' ').trim();
  if (!text) {
    console.error('Usage: bun run cli simulate "رسالة تجريبية" [--chat <chatId>] [--as-of <ISO|epochMs>]');
    process.exit(1);
  }
  console.log(`\n🧪 Testing Gemini Moderator Agent with message: "${text}"...\n`);
  const rawMemory = new MemoryStore();
  const memory = asOfTimestamp !== undefined ? createPointInTimeMemoryView(rawMemory, asOfTimestamp) : rawMemory;
  if (asOfTimestamp !== undefined) {
    const visibleMessages = memory.getMessages(chatId, 100).length;
    const visibleMemories = memory.getContactMemories('default', chatId).length;
    const visibleFolds = memory.getFolds(chatId).length;
    console.log(`⏱️  Point-in-Time Replay <= ${new Date(asOfTimestamp).toISOString()} (messages=${visibleMessages}, memories=${visibleMemories}, folds=${visibleFolds})`);
  }
  const gemini = createGeminiClient(process.env);
  const mcpManager = new McpClientManager();
  await mcpManager.initialize();
  const agent = new ModeratorAgent(gemini, memory, { mcpClientManager: mcpManager });

  const start = performance.now();
  let result;
  try {
    result = await agent.processInboundMessage({
      id: `cli_test_${Date.now()}`,
      chatId,
      sender: chatId,
      senderName: 'عميل تجريبي',
      text,
      timestamp: asOfTimestamp ?? Date.now(),
      isFromMe: false,
      type: 'text'
    }, { dryRun: true });
  } finally {
    await mcpManager.shutdown();
  }
  const elapsed = Math.round(performance.now() - start);

  console.log('--- Agent Decision ---');
  if (result.decision.modelRouting) {
    const r = result.decision.modelRouting;
    console.log(`Model Routing (Jev): [${r.tier.toUpperCase()}] -> ${r.selectedModel} (confidence: ${(r.confidence * 100).toFixed(0)}%, latency: ${r.routerLatencyMs}ms)`);
  }
  console.log(`Action: ${result.decision.action.toUpperCase()}`);
  console.log(`Intent: ${result.decision.intent}`);
  console.log(`Confidence: ${(result.decision.confidence * 100).toFixed(0)}%`);
  console.log(`Reasoning: ${result.decision.reasoning}`);
  if (result.decision.externalToolCalls?.length) {
    console.log('External MCP Tools:');
    for (const tc of result.decision.externalToolCalls) {
      console.log(`  - ${tc.namespacedName} [${tc.risk}] -> ${tc.decision}${tc.ok !== undefined ? ` (ok=${tc.ok})` : ''}`);
    }
  }
  console.log(`Simulated Typing Delay: ${result.decision.simulatedDelayMs}ms`);
  if (result.decision.replyText) {
    console.log(`\n💬 Proposed Human Reply:\n"${result.decision.replyText}"`);
  }
  if (result.decision.suggestedReaction) {
    console.log(`Suggested Reaction: ${result.decision.suggestedReaction}`);
  }
  console.log(`\n(Execution time: ${elapsed}ms)`);
}

async function pair(phoneNumber?: string) {
  console.log('📱 [WhatsApp Pairing] Starting WhatsApp companion client...');
  const client = new WhatsAppSocketClient({
    sessionDir: resolveDataPath(DATA_DIRECTORIES.session.dir),
    onStateChange: (state) => {
      if (state.state === 'qr_ready') {
        console.log('\n📷 [QR Code Ready] Open the Web UI at http://localhost:3000 to scan the QR code!\n');
      } else if (state.state === 'pairing_code_ready') {
        console.log(`\n🔑 [Pairing Code] Enter this 8-digit code on WhatsApp: ${state.pairingCode}\n`);
      } else if (state.state === 'connected') {
        console.log(`\n✅ Connected to WhatsApp as: ${state.connectedUser?.name || state.connectedUser?.phone}\n`);
      }
    }
  });
  await client.start(phoneNumber);
}

switch (command) {
  case 'doctor':
    await doctor(args);
    break;
  case 'simulate':
    await simulate(args);
    break;
  case 'pair':
    await pair(args[0]);
    break;
  case 'db':
    if (args[0] === 'status') {
      // #248: read-only; prints each data file's schema versions for support.
      const dataDir = resolveDataDir();
      console.log(formatSchemaStatus(dataDir, collectSchemaStatus(dataDir)));
    } else {
      console.log('Usage: bun run cli db status');
      process.exitCode = 1;
    }
    break;
  default:
    console.log(`
Fable Agentic WhatsApp CLI
Usage:
  bun run cli doctor [--preflight] [--strict]
                                     Install preflight plus live readiness; exits 1 on any failure
  bun run cli simulate "<text>"      Test Gemini moderator response from CLI
  bun run cli pair [phone]           Initiate WhatsApp companion pairing
  bun run cli db status              Show the schema version of each data file
  bun run dev                        Start full web server + agent engine
  bun run mcp                        Start Model Context Protocol stdio server
`);
}
