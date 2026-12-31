import { liveSettingsModel } from './domain/setup-state';
import { llmKnownModelIds } from './ai/providers/llm-provider';
import { createLlmProvider } from './ai/provider-config';
import { ModeratorAgent } from './ai/moderator-agent';
import { createPointInTimeMemoryView, MemoryStore } from './domain/memory-store';
import { resolveDataDir, resolveDataPath } from './domain/data-dir';
import { WhatsAppSocketClient } from './transport/whatsapp-socket';
import { resolveEgressProxyConfig } from './transport/egress-proxy';
import { existsSync, statSync } from 'node:fs';
import {
  syncMetaTemplateLifecycle,
  templateSendBlockReason,
} from './domain/meta-template-lifecycle';
import { MetaCloudApi } from './transport/meta-cloud-api';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { McpClientManager } from './mcp/client-manager';
import { collectSchemaStatus, formatSchemaStatus } from './persistence/sqlite/db-status';
import { DATA_DIRECTORIES } from './persistence/sqlite/data-files';
import { claimBackfillStatus, runClaimGateBackfill } from './domain/claim-gate-backfill';
import { pairRefusal, probeOwner } from './observability/owner-probe';
import { authorizeExecution, cliPrincipal } from './security/execution-authorization';
import { askJevChoice, callJevModelRoute, isJevConfigured } from './ai/model-router';
import { FastDecisionRunner } from './ai/fast-decision/runner';
import { REPLAY_FIXTURES, replayFastDecisions } from './ai/fast-decision/replay';
import { contact } from './cli-contact-command';
import { rotateStoreKeyCommand } from './cli-store-key-command';
import { doctor } from './cli-doctor-command';
import { rotateVoiceKeyCommand } from './cli-voice-samples-command';
import { auditCommand } from './security/audit-chain-command';
import {
  CLI_EXIT,
  cliError,
  cliOk,
  cliResultFromCapture,
  emitCliResult,
  parseGlobalJsonFlag,
} from './cli-output';
import { captureConsoleLines } from './cli-capture';
import { chatsCommand, eventsCommand, messagesCommand } from './cli-read-commands';
import { inspectCommand } from './cli-inspect-command';
import { defaultSendDeps, sendCommand, sendsLookupCommand } from './cli-send-command';
import {
  archiveCommand,
  backup,
  drillsCommand,
  migrateCheckCommand,
  rollbackCommand,
  upgradeCommand,
  migrateAccountCommand,
  pilotCheckCommand,
  restore,
} from './cli-operations-command';

resolveRuntimeDatastore();

const { json: jsonMode, rest: argvRest } = parseGlobalJsonFlag(process.argv.slice(2));
const [command, ...args] = argvRest;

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
  const llmProvider = createLlmProvider(process.env);
  const mcpManager = new McpClientManager();
  await mcpManager.initialize();
  const agent = new ModeratorAgent(llmProvider, memory, { mcpClientManager: mcpManager });
  llmProvider.setUnifiedModel(() => liveSettingsModel(agent.getPersona().model, llmKnownModelIds(llmProvider.models)));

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

/** #201 slice 3: pairing through the running agent over the pinned-TLS attach channel. */
async function pairViaOwner(phoneNumber?: string) {
  const { connectAttachedClient, readRuntimeAttachClientConfig } = await import('./mcp/runtime-attach-client');
  const { pairThroughOwner } = await import('./mcp/attached-pairing');
  const QRCode = await import('qrcode');
  let client: Awaited<ReturnType<typeof connectAttachedClient>> | undefined;
  try {
    client = await connectAttachedClient(readRuntimeAttachClientConfig(process.env));
    const remote = client;
    const outcome = await pairThroughOwner({
      caller: { callTool: (name, toolArgs) => remote.callTool({ name, arguments: toolArgs }) },
      ...(phoneNumber ? { phone: phoneNumber } : {}),
      show: async (kind, value) => {
        if (kind === 'code') console.log(`\n🔑 [Pairing Code] Enter this 8-digit code on WhatsApp: ${value}\n`);
        else console.log(`\n${await QRCode.toString(value, { type: 'terminal', small: true })}\nScan this in WhatsApp > Linked devices.\n`);
      },
    });
    if (outcome === 'connected') console.log('\n✅ The agent is connected to WhatsApp.\n');
    else if (outcome === 'already_connected') console.log('The agent is already connected to WhatsApp; nothing to pair.');
    else {
      console.error('Pairing did not finish in time. Run this again for a fresh code.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Pairing through the agent failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    await client?.close();
  }
}

async function pair(phoneNumber?: string) {
  // #201: a running agent owns the session; never start a second socket beside it. With the
  // pairing grant configured, pair through the agent instead.
  const owner = await probeOwner({ env: process.env });
  const refusal = pairRefusal(owner);
  if (refusal && owner.reachable && owner.transportMode === 'baileys' && process.env.RUNTIME_ATTACH_PAIR === '1') {
    await pairViaOwner(phoneNumber);
    return;
  }
  if (refusal) {
    console.error(`${refusal} To pair from this terminal through the agent, set RUNTIME_ATTACH_PAIR=1 with the runtime attach settings on both sides.`);
    process.exitCode = 1;
    return;
  }
  console.log('📱 [WhatsApp Pairing] Starting WhatsApp companion client...');
  const client = new WhatsAppSocketClient({
    sessionDir: resolveDataPath(DATA_DIRECTORIES.session.dir),
    // #494: pairing egress obeys the same proxy policy as the server socket.
    egressProxy: resolveEgressProxyConfig(process.env),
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
  try {
    await client.start(phoneNumber);
  } catch (error) {
    // The session lock refuses a second socket; say what to do instead of a stack trace.
    if (error instanceof Error && error.message.includes('already owned')) {
      console.error('Another running agent owns the WhatsApp session. Pair from its dashboard, or stop it first and run this again.');
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

/** #320 backfill: pair historical draft-held claim-gate verdicts to sent replies. */
function claimsCommand(options: string[]) {
  const [action] = options;
  if (action !== 'backfill' && action !== 'backfill-status') {
    console.log('Usage: bun run cli claims backfill [--apply --yes] [--batch N] | claims backfill-status');
    process.exitCode = 1;
    return;
  }
  const memory = new MemoryStore({ dataDir: resolveDataDir() });
  try {
    if (action === 'backfill-status') {
      const status = claimBackfillStatus(memory);
      console.log(JSON.stringify(status, null, 2));
      const pending = status.pending.counts;
      console.log(`Pending: ${pending.paired} pairable, ${pending.ambiguous} ambiguous (refused), ${pending.unpaired} unpaired, ${pending.alreadyPresent} already present.`);
      return;
    }
    const apply = options.includes('--apply');
    if (apply && !options.includes('--yes')) {
      console.log('Backfill apply writes provable claim-gate pairings beside sent messages. Run it again with --apply --yes, or without --apply for a dry-run report.');
      process.exitCode = 1;
      return;
    }
    const batchFlag = options.indexOf('--batch');
    const batchSize = batchFlag >= 0 ? Number(options[batchFlag + 1]) : undefined;
    let cursor: string | undefined;
    const totals = { paired: 0, written: 0, alreadyPresent: 0, ambiguous: 0, unpaired: 0, ineligible: 0 };
    let report = runClaimGateBackfill(memory, { dryRun: !apply, batchSize, cursor, actor: 'cli' });
    for (let guard = 0; guard < 10000; guard += 1) {
      totals.paired += report.counts.paired;
      totals.written += report.counts.written;
      totals.alreadyPresent += report.counts.alreadyPresent;
      totals.ambiguous += report.counts.ambiguous;
      totals.unpaired += report.counts.unpaired;
      totals.ineligible += report.counts.ineligible;
      if (!apply || report.done) break;
      cursor = report.nextCursor;
      report = runClaimGateBackfill(memory, { dryRun: false, batchSize, cursor, actor: 'cli' });
    }
    console.log(JSON.stringify({ ...report, totals }, null, 2));
    console.log(apply
      ? `Backfill applied: ${totals.written} verdict(s) written beside sent messages, ${totals.ambiguous} ambiguous pair(s) refused, ${totals.unpaired} unpaired.`
      : `Dry run: ${totals.paired} provable pairing(s) pending, ${totals.ambiguous} ambiguous (refused), ${totals.unpaired} unpaired, ${totals.alreadyPresent} already present.`);
  } finally {
    memory.close();
  }
}

/** #417: inspect or refresh the synced Meta template lifecycle. */
async function metaTemplatesCommand(cliArgs: string[]) {
  const dataDir = resolveDataDir();
  const store = new MemoryStore({ dataDir });
  try {
    const templateStore = store.getMetaTemplateStore();
    if (cliArgs[0] === 'sync') {
      const config = {
        graphVersion: process.env.META_CLOUD_GRAPH_VERSION ?? '',
        phoneNumberId: process.env.META_CLOUD_PHONE_NUMBER_ID ?? '',
        businessAccountId: process.env.META_CLOUD_BUSINESS_ACCOUNT_ID ?? '',
        accessToken: process.env.META_CLOUD_ACCESS_TOKEN ?? '',
        appSecret: process.env.META_CLOUD_APP_SECRET ?? '',
        webhookVerifyToken: process.env.META_CLOUD_VERIFY_TOKEN ?? '',
      };
      const missing = Object.entries(config).filter(([, value]) => !value).map(([name]) => name);
      if (missing.length) throw new Error(`Meta template sync needs the Meta Cloud variables set (missing config fields: ${missing.join(', ')})`);
      const client = new MetaCloudApi({ config });
      const result = await syncMetaTemplateLifecycle((page) => client.listTemplates(page), templateStore, Date.now);
      console.log(`Synced ${result.synced} Meta template(s) across ${result.pages} page(s)${result.complete ? '' : ' (partial: page cap reached)'}.`);
    } else if (cliArgs[0] !== 'list' && cliArgs[0] !== undefined) {
      console.log('Usage: bun run cli templates [list|sync]');
      process.exitCode = 1;
      return;
    }
    const sync = templateStore.getSyncState();
    console.log(sync && sync.lastSyncAt > 0
      ? `Last sync: ${new Date(sync.lastSyncAt).toISOString()} (${sync.lastSyncComplete ? 'complete' : 'partial'}, ${sync.templateCount} template(s))${sync.lastError ? `; last error: ${sync.lastError}` : ''}`
      : 'Meta templates have never been synced.');
    for (const template of templateStore.listTemplates()) {
      const reason = templateSendBlockReason(template, sync, template.name);
      console.log(`  ${template.name} (${template.language}) — ${template.status}${template.qualityScore ? `, quality ${template.qualityScore}` : ''}${reason ? ` — blocked: ${reason}` : ' — sendable'}`);
    }
  } finally {
    store.close();
  }
}

const formatRate = (value: number | null) => value === null ? 'n/a' : `${Math.round(value * 100)}%`;

/** #456: Jev fast-decision operator cards and offline replay seeding. */
async function fastDecisionsCommand(flags: string[]) {
  const memory = new MemoryStore({ dataDir: resolveDataDir() });
  try {
    const store = memory.getFastDecisionStore();
    const runner = new FastDecisionRunner({ store });
    if (flags[0] === 'replay') {
      if (!isJevConfigured()) {
        console.log('Jev is not configured (TYPESAFE_API_KEY + JEV_EXTERNAL_ROUTING_ALLOWED=true); replay would record coverage only.');
      }
      const summary = await replayFastDecisions({
        store,
        fixtures: REPLAY_FIXTURES,
        jevChoice: (task, text) => askJevChoice({
          message: text,
          questionId: task.id,
          instructions: task.jevQuestion.instructions,
          criteria: task.jevQuestion.criteria,
        }),
        routeModel: (input) => callJevModelRoute(input),
      });
      console.log(`Replayed ${summary.fixtures} fixtures (mode=replay observations recorded):`);
      for (const [taskId, task] of Object.entries(summary.tasks)) {
        const rate = task.rate === null ? 'n/a' : `${Math.round(task.rate * 100)}%`;
        console.log(`  ${taskId}: compared=${task.compared} agreed=${task.agreed} concordance=${rate} coverage=${task.coverage}`);
      }
      return;
    }
    if (flags[0] !== undefined && flags[0] !== 'list') {
      console.error('Usage: bun run cli fast-decisions [list|replay]');
      process.exitCode = 1;
      return;
    }
    for (const card of runner.operatorCards()) {
      console.log(`${card.id} [${card.family}] state=${card.effectiveState} (stored=${card.storedState ?? 'default'}) breaker=${card.breaker.state}`);
      console.log(`  concordance 7d=${formatRate(card.concordance.d7.rate)} (${card.concordance.d7.compared}) 30d=${formatRate(card.concordance.d30.rate)} (${card.concordance.d30.compared}) replay=${formatRate(card.concordance.replay.rate)} (${card.concordance.replay.compared})`);
      console.log(`  coverage30d=${card.coverage.count30d} latency avg=${card.latency.avgMs ?? 'n/a'}ms p95=${card.latency.p95Ms ?? 'n/a'}ms cost30d=${card.costMicroUsd30d}µ$`);
      console.log(`  blockers: ${card.blockers.length ? card.blockers.join(', ') : 'none'}`);
    }
  } finally {
    memory.close();
  }
}

const CLI_COMMANDS = new Set(['audit', 'fast-decisions', 'archive', 'contact', 'claims', 'backup', 'restore', 'doctor', 'drills', 'migrate-check', 'migrate-account', 'upgrade', 'rollback', 'pilot-check', 'rotate-voice-key', 'rotate-store-key', 'templates', 'simulate', 'pair', 'db', 'events', 'chats', 'messages', 'send', 'sends', 'inspect']);

/** #205 slice 3: every CLI command runs through the shared execution gate. */
function cliAuthorized(name: string): boolean {
  const dataDir = resolveDataDir();
  const principal = cliPrincipal({
    processUid: process.getuid?.(),
    dataDirUid: existsSync(dataDir) ? statSync(dataDir).uid : undefined,
  });
  const decision = authorizeExecution(principal, { surface: 'cli', command: name });
  if (decision.allowed) return true;
  if (jsonMode) emitCliResult(cliError(name, 'access_refused', decision.message), (line) => console.log(line));
  else console.error(`${name} refused: ${decision.message}`);
  process.exitCode = CLI_EXIT.accessRefused;
  return false;
}

async function dispatch(): Promise<void> {
switch (command && CLI_COMMANDS.has(command) && !cliAuthorized(command) ? 'refused' : command) {
  case 'refused':
    break;
  case 'fast-decisions':
    try {
      await fastDecisionsCommand(args);
    } catch (error) {
      console.error(`fast-decisions failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'archive':
    try {
      await archiveCommand(args);
    } catch (error) {
      console.error(`archive failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'contact':
    try {
      await contact(args);
    } catch (error) {
      console.error(`contact ${args[0] ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'audit':
    process.exitCode = auditCommand(args, resolveDataDir(), (line) => console.log(line));
    break;
  case 'claims':
    try {
      claimsCommand(args);
    } catch (error) {
      console.error(`claims ${args[0] ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'backup':
  case 'restore':
    try {
      if (command === 'backup') backup(args);
      else restore(args);
    } catch (error) {
      console.error(`${command} failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'doctor':
    await doctor(args);
    break;
  case 'drills':
    try {
      await drillsCommand(args);
    } catch (error) {
      console.error(`drills failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'migrate-check':
    try {
      await migrateCheckCommand(args);
    } catch (error) {
      console.error(`migrate-check failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'upgrade':
    try {
      await upgradeCommand(args);
    } catch (error) {
      console.error(`upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'rollback':
    try {
      await rollbackCommand(args);
    } catch (error) {
      console.error(`rollback failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'migrate-account':
    try {
      migrateAccountCommand(args);
    } catch (error) {
      console.error(`migrate-account failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'rotate-store-key':
    rotateStoreKeyCommand(args);
    break;
  case 'rotate-voice-key':
    try {
      rotateVoiceKeyCommand(args);
    } catch (error) {
      console.error(`rotate-voice-key failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'pilot-check':
    try {
      await pilotCheckCommand(args);
    } catch (error) {
      console.error(`pilot-check failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'templates':
    try {
      await metaTemplatesCommand(args);
    } catch (error) {
      console.error(`templates failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'simulate':
    await simulate(args);
    break;
  case 'pair':
    await pair(args[0]);
    break;
  case 'events':
    await eventsCommand(args);
    break;
  case 'chats':
    try {
      chatsCommand(args, jsonMode);
    } catch (error) {
      console.error(`chats failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'send':
    await sendCommand(args, jsonMode, defaultSendDeps());
    break;
  case 'sends':
    sendsLookupCommand(args, jsonMode, resolveDataDir());
    break;
  case 'messages':
    try {
      messagesCommand(args, jsonMode);
    } catch (error) {
      console.error(`messages failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'inspect':
    try {
      inspectCommand(args, jsonMode);
    } catch (error) {
      console.error(`inspect failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    break;
  case 'db':
    if (args[0] === 'status') {
      // #248: read-only; prints each data file's schema versions for support.
      const dataDir = resolveDataDir();
      if (jsonMode) {
        emitCliResult(cliOk('db', { status: collectSchemaStatus(dataDir) }), (line) => console.log(line));
      } else {
        console.log(formatSchemaStatus(dataDir, collectSchemaStatus(dataDir)));
      }
    } else {
      console.log('Usage: bun run cli db status');
      process.exitCode = 1;
    }
    break;
  default:
    // Help and no command succeed; a mistyped command must fail so scripts notice.
    if (command && !['help', '--help', '-h'].includes(command)) {
      if (jsonMode) {
        emitCliResult(cliError(command, 'invalid_input', `Unknown command: ${command}`), (line) => console.log(line));
        process.exitCode = CLI_EXIT.invalidInput;
        break;
      }
      console.error(`Unknown command: ${command}`);
      process.exitCode = CLI_EXIT.invalidInput;
    }
    if (jsonMode) {
      emitCliResult(cliOk('help', { commands: [...CLI_COMMANDS].toSorted(), exitCodes: CLI_EXIT }), (line) => console.log(line));
      break;
    }
    console.log(`
Fable Agentic WhatsApp CLI
Usage:
  bun run cli doctor [--preflight] [--strict] [--export [file|-]]
                                     Install preflight plus live readiness; exits 1 on any failure
  bun run cli templates [list|sync]  Show or refresh synced Meta template approval statuses
  bun run cli simulate "<text>"      Test Gemini moderator response from CLI
  bun run cli pair [phone]           Initiate WhatsApp companion pairing
  bun run cli events [--since <id>] [--all] [--watch [--cursor-file <path>] [--ack]]
  bun run cli chats list|search <query> [--limit N]
  bun run cli messages search <query> [--chat <id>] [--limit N]
  bun run cli send <chatId> --text <msg> [--idempotency-key <key>] [--wait <seconds>]
                                     Send via the running agent's SendLedger (CLI_SEND_ENABLED=1)
  bun run cli sends lookup --idempotency-key <key>
                                     Tail the running agent's messages, receipts and connection state
  bun run cli db status              Show the schema version of each data file
  bun run cli inspect status         Counts, newest message and schema from a private copy (safe while running)
  bun run cli fast-decisions [list|replay]
                                     Jev fast-decision lifecycle cards; replay seeds concordance
  bun run cli backup [--out <folder>] [--no-session]
                                     Snapshot the data directory while the agent runs
  bun run cli restore <folder>       Restore a backup into an empty data directory
  bun run cli drills [clean-install|upgrade|rollback|crash|mode-rollback|second-owner|all] [--keep]
                                     Prove install, upgrade, rollback, crash recovery, mode rollback and second-owner refusal on throwaway data
  bun run cli migrate-account <id> --work <folder> [--apply]
                                     Plan (or with --apply, run) moving this data directory into a registered account
  bun run cli pilot-check --out <folder> [--signoff "<name>"]
                                     Run the pilot gate and write its evidence; a sign-off counts only when all pass
  bun run cli rotate-voice-key [--apply]
                                     Re-encrypt retained voice samples from WA_VOICE_SAMPLE_KEY_PREVIOUS to WA_VOICE_SAMPLE_KEY
  bun run cli contact export <phone> [--out <file>]
                                     Export everything about one contact as JSON
  bun run cli contact delete <phone> --yes
                                     Erase one contact (stop the agent first)
  bun run cli contact duplicates     List possible duplicate contacts (phone variants)
  bun run cli contact merge <sourceChatId> <survivorChatId> [--yes]
                                     Preview a contact merge; --yes applies it (audited)
  bun run cli contact backfill [--apply --yes] [--batch N]
                                     Report legacy chat ids; --apply --yes canonicalizes them
  bun run cli claims backfill [--apply --yes] [--batch N]
                                     Pair historical claim-gate verdicts to sent replies
  bun run cli claims backfill-status Backfill audit ledger plus pending pairing counts
  bun run cli audit verify          Check the audit chain; prints its length and the first broken row
  bun run dev                        Start full web server + agent engine
  bun run mcp                        Start Model Context Protocol stdio server

Global flag: --json emits one structured result {ok, command, data|error} on stdout.
Exit codes: 0 ok, 2 invalid input, 3 unavailable, 4 access refused, 5 login needed,
  6 human action required, 7 wait deadline, 8 uncertain outcome (never auto-resend),
  9 terminal failure.
`);
}

}

// Watch mode streams NDJSON lines directly; the one-object envelope
// would swallow them until the stream ends.
const watchMode = command === 'events' && args.includes('--watch');
if (jsonMode && command && CLI_COMMANDS.has(command) && !watchMode) {
  const lines = await captureConsoleLines(dispatch);
  const { result, exitCode } = cliResultFromCapture(command, lines, Number(process.exitCode ?? 0));
  process.exitCode = exitCode;
  emitCliResult(result, (line) => console.log(line));
} else {
  await dispatch();
}
