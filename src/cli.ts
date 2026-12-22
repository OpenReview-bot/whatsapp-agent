import { createLlmProvider, resolveGeminiProviderConfig } from './ai/provider-config';
import { ModeratorAgent } from './ai/moderator-agent';
import { createPointInTimeMemoryView, MemoryStore } from './domain/memory-store';
import { resolveDataDir, resolveDataPath } from './domain/data-dir';
import { WhatsAppSocketClient } from './transport/whatsapp-socket';
import { probeEgressProxy, resolveEgressProxyConfig } from './transport/egress-proxy';
import { isPairedCreds } from './transport/paired-creds';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatDoctorReport, runDoctor, verifyBaileysPatch, verifyOfflineDrain } from './doctor';
import { buildDiagnosticBundle, diagnosticBundleFileName, readAppVersion } from './observability/diagnostic-bundle';
import { capabilityMatrix, resolveRuntimeProfile } from './runtime-profile';
import { syncMetaTemplateLifecycle, templateSendBlockReason } from './domain/meta-template-lifecycle';
import { MetaCloudApi } from './transport/meta-cloud-api';
import { RECYCLE_WINDOW_MS, evaluateMuteSignal } from './transport/mute-signal';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { McpClientManager } from './mcp/client-manager';
import { collectSchemaStatus, formatSchemaStatus } from './persistence/sqlite/db-status';
import { DATA_DIRECTORIES, dataFilePath } from './persistence/sqlite/data-files';
import { readConsentedRosterOwnerSummaries } from './agent/team-coordinator/production-participant-authorization';
import { openReadOnlyDatabase } from './persistence/sqlite/datastore';
import { createBackup, restoreBackup } from './persistence/backup';
import {
  formatDrillReport,
  runCleanInstallDrill,
  runRollbackDrill,
  runUpgradeDrill,
  type DrillName,
} from './persistence/install-drills';
import { supportedSchemaVersions } from './persistence/supported-versions';
import { eraseContact, exportContact, scrubLearningMirror } from './persistence/data-subject/data-subject';
import { applyPhoneBackfill } from './crm/contact-backfill';
import { claimBackfillStatus, runClaimGateBackfill } from './domain/claim-gate-backfill';
import { applyContactMerge, ContactMergeError, findDuplicateGroups, planContactMerge } from './crm/contact-merge';
import { AttributionStore } from './attribution/store';
import { resolveLearningMirror } from './persistence/learning-mirror-config';
import { buildGcloudEnv } from './spawn-env';
import { localOwnerAddress, pairRefusal, probeOwner } from './observability/owner-probe';
import { tailEvents } from './observability/event-tail';
import { runCrashDrill } from './persistence/crash-drill';
import { runModeRollbackDrill } from './persistence/mode-drill';
import { runSecondOwnerDrill } from './persistence/second-owner-drill';
import { openAccountRegistry } from './accounts/account-binding';
import { planAccountMigration, runAccountMigration } from './accounts/account-migration';
import { formatPilotEvidence, runPilotGate, writePilotEvidence } from './accounts/pilot-gate';
import { authorizeExecution, cliPrincipal } from './security/execution-authorization';
import { askJevChoice, callJevModelRoute, isJevConfigured } from './ai/model-router';
import { FastDecisionRunner } from './ai/fast-decision/runner';
import { REPLAY_FIXTURES, replayFastDecisions } from './ai/fast-decision/replay';

resolveRuntimeDatastore();

const [command, ...args] = process.argv.slice(2);

function runGcloud(gcloudArgs: string[]) {
  const proc = Bun.spawn(['gcloud', ...gcloudArgs], { stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL', env: buildGcloudEnv() });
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
  const exportTarget = exportFlagTarget(flags);
  // `--export -` keeps stdout to the bundle alone so it can be piped.
  if (exportTarget !== '-') console.log('🔍 [Fable Agentic WhatsApp Doctor] Diagnosing environment...\n');
  const preflightOnly = flags.includes('--preflight');
  const dataDir = resolveDataDir();
  const report = await runDoctor({
    bunVersion: Bun.version,
    // WA-AUDIT-01: probe the same credential the runtime resolves, never a forced provider.
    env: { ...process.env, GEMINI_PROVIDER: doctorModelProvider() },
    openStorage: () => new MemoryStore({ dataDir }).listChats().length,
    // WA-011: prove a write commits instead of trusting a stats read.
    testStorageWrite: () => new MemoryStore({ dataDir }).verifyWriteCommit(),
    // #452: per-table sizes for the retention growth warning.
    storageSize: () => new MemoryStore({ dataDir }).getTableSizeBreakdown(),
    // #580: per-chat history coverage watermark rollup.
    historyCoverage: () => {
      const store = new MemoryStore({ dataDir });
      try {
        return store.getHistoryCoverageRollup();
      } finally {
        store.close();
      }
    },
    baileysPatched: () => {
      try {
        const content = readFileSync('./node_modules/@whiskeysockets/baileys/lib/Utils/validate-connection.js', 'utf8');
        const socketSource = readFileSync('./node_modules/@whiskeysockets/baileys/lib/Socket/socket.js', 'utf8');
        return verifyBaileysPatch(content) && verifyOfflineDrain(socketSource);
      } catch {
        return false;
      }
    },
    // WA-011: key presence is not validity; list models with the key, bounded.
    verifyModelKey: async () => {
      const key = process.env.GEMINI_API_KEY;
      if (!key) return false;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=1`, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000)
      });
      return res.status === 200;
    },
    // #258 slice 6: live Vertex draft mount token-exchange probe (real transport; the supplier bounds it).
    vertexDraftFetch: (url, init) => fetch(url, init),
    // #258 slice 12: per-owner consented-roster partitions from the host store.
    consentedRosterOwners: () => {
      try {
        const db = openReadOnlyDatabase(dataFilePath('main', dataDir));
        try {
          return readConsentedRosterOwnerSummaries(db);
        } finally {
          db.close();
        }
      } catch {
        return undefined;
      }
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
    ownerProbe: () => probeOwner({ env: process.env }),
    sessionPaired: () => {
      try {
        const creds = JSON.parse(readFileSync(join(dataDir, DATA_DIRECTORIES.session.dir, 'creds.json'), 'utf8'));
        return isPairedCreds(creds);
      } catch { return false; }
    },
    // #413: verify Meta phone quality + messaging tier; doctor only calls this in meta-cloud mode.
    metaPhoneHealth: async () => new MetaCloudApi({
      config: {
        graphVersion: process.env.META_CLOUD_GRAPH_VERSION ?? '',
        phoneNumberId: process.env.META_CLOUD_PHONE_NUMBER_ID ?? '',
        businessAccountId: process.env.META_CLOUD_BUSINESS_ACCOUNT_ID ?? '',
        accessToken: process.env.META_CLOUD_ACCESS_TOKEN ?? '',
        appSecret: process.env.META_CLOUD_APP_SECRET ?? '',
        webhookVerifyToken: process.env.META_CLOUD_VERIFY_TOKEN ?? ''
      }
    }).fetchPhoneHealth(),
    // #494: prove the configured egress proxy can tunnel to WhatsApp.
    egressProxyProbe: (config) => probeEgressProxy(config),
    // #461: calendar binding credential health (OAuth refresh exchange or static env presence).
    checkCalendarBindings: async () => {
      const brandId = process.env.AGENT_AUTOPILOT_BRAND_ID?.trim();
      if (!brandId || process.env.WA_OWNER_AGENDA_ENABLED !== '1') return [];
      const store = new MemoryStore({ dataDir, brandId });
      try {
        return await store.createOwnerAgenda(brandId, () => false).bindingHealthAll();
      } finally {
        store.close();
      }
    },
    // #461: reminder channel readiness (env-name resolution only).
    checkReminderChannels: async () => {
      const brandId = process.env.AGENT_AUTOPILOT_BRAND_ID?.trim();
      if (!brandId || process.env.WA_OWNER_AGENDA_ENABLED !== '1') return null;
      const store = new MemoryStore({ dataDir, brandId });
      try {
        const agenda = store.createOwnerAgenda(brandId, () => false);
        const status = agenda.reminderStatus();
        return {
          emailConfigured: status.emailConfigured,
          smsConfigured: status.smsConfigured,
          // WhatsApp reminders ride the main WhatsApp transport (checked
          // separately); readiness here is channel enablement.
          whatsappConfigured: agenda.listSchedules().some(s => s.reminderChannels?.whatsapp ?? true),
          whatsappTemplateConfigured: status.whatsappTemplateConfigured,
          whatsappTemplateSendable: status.whatsappTemplateSendable,
          smsInboundConfigured: status.optout.smsInboundConfigured,
          emailUnsubscribeConfigured: status.optout.emailUnsubscribeConfigured,
          servicesEnabled: agenda.listSchedules().filter(s =>
            (s.reminderChannels?.whatsapp ?? true) || s.reminderChannels?.email || s.reminderChannels?.sms).length,
        };
      } finally {
        store.close();
      }
    },
    // #461 remainder: booking payment slot readiness (env-name resolution only).
    checkBookingPayments: async () => {
      const brandId = process.env.AGENT_AUTOPILOT_BRAND_ID?.trim();
      if (!brandId || process.env.WA_OWNER_AGENDA_ENABLED !== '1') return null;
      const store = new MemoryStore({ dataDir, brandId });
      try {
        const status = store.createOwnerAgenda(brandId, () => false).paymentStatus();
        return {
          configured: status.configured,
          checkoutResolvable: status.checkoutResolvable,
          webhookConfigured: status.webhookConfigured,
          servicesWithTerms: status.servicesWithTerms,
          refundsPending: status.counts.refund_pending + status.counts.partially_refunded,
          balancesOverdue: status.counts.balance_overdue,
        };
      } finally {
        store.close();
      }
    },
    metaTemplateHealth: () => {
      const store = new MemoryStore({ dataDir });
      try {
        const templateStore = store.getMetaTemplateStore();
        const sync = templateStore.getSyncState();
        const templates = templateStore.listTemplates();
        return {
          ...(sync && sync.lastSyncAt > 0 ? { lastSyncAt: sync.lastSyncAt } : {}),
          total: templates.length,
          nonSendable: templates
            .filter((template) => templateSendBlockReason(template, sync, template.name) !== null)
            .map((template) => ({ name: template.name, language: template.language, status: template.status })),
        };
      } finally {
        store.close();
      }
    },
    // #453: durable CRM webhook alert counts for the doctor warning.
    webhookAlerts: () => {
      const store = new MemoryStore({ dataDir });
      try {
        return store.getCrmStore().webhookAlertSummary();
      } finally {
        store.close();
      }
    },
    // #297: recorded draft-outcome tally for the calibration check.
    draftOutcomes: () => {
      const store = new MemoryStore({ dataDir });
      try {
        return store.getDraftOutcomeSummary();
      } finally {
        store.close();
      }
    },
    // #504: Chatwoot bridge health from durable bridge state (no network).
    chatwootHealth: () => {
      const store = new MemoryStore({ dataDir });
      try {
        const chatwoot = store.getChatwootStore();
        const settings = chatwoot.getSettings();
        const health = chatwoot.health();
        return {
          enabled: settings.enabled,
          configured: settings.baseUrl.length > 0 && settings.accountId >= 1 && settings.inboxId >= 1 && Boolean(process.env.CHATWOOT_API_TOKEN?.trim()),
          pausedReason: health.pausedReason,
          dead: health.dead,
          pending: health.pending + health.failed,
          unmappedAssignments: chatwoot.syncCounts().unmappedAssignments,
          overdueSnoozes: health.overdueSnoozes,
          lastSyncAt: health.lastSyncAt,
        };
      } finally {
        store.close();
      }
    },
    // #451: evaluate the durable mute facts the watchdog and readiness use.
    transportHealth: () => {
      const store = new MemoryStore({ dataDir });
      try {
        const health = store.getTransportHealthStore();
        const snapshot = health.snapshot();
        const now = Date.now();
        const mode = (process.env.WHATSAPP_TRANSPORT ?? 'baileys').trim().toLowerCase() === 'meta-cloud' ? 'meta-cloud' as const : 'baileys' as const;
        const evidence = store.getSendLedger().getMuteEvidence(now);
        const evaluation = evaluateMuteSignal({
          now,
          mode,
          state: mode === 'meta-cloud' ? 'meta-cloud' : snapshot.state,
          connectedSince: snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : null,
          lastInboundAt: snapshot.lastInboundAt,
          lastReceiptAt: snapshot.lastReceiptAt,
          sends: evidence.sends,
          transportFailures: evidence.transportFailures,
        });
        return {
          state: snapshot.state,
          mute: evaluation.mute,
          alertActive: snapshot.alertActiveSince !== null,
          episodeAgeMs: evaluation.episodeAgeMs,
          recycleAttemptsInWindow: health.recycleAttempts(now - RECYCLE_WINDOW_MS).length,
        };
      } finally {
        store.close();
      }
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
  if (exportTarget !== '-') console.log(formatDoctorReport(report, { preflightOnly }));
  if (exportTarget !== undefined) writeDiagnosticExport(exportTarget, report, dataDir);
  process.exitCode = report.exitCode;
}

/** #212: `--export [path|-]`; absent means no export, a bare flag means a timestamped file here. */
function exportFlagTarget(flags: string[]): string | undefined {
  const inline = flags.find((flag) => flag.startsWith('--export='));
  if (inline) return inline.slice('--export='.length) || diagnosticBundleFileName(Date.now());
  const index = flags.indexOf('--export');
  if (index === -1) return undefined;
  const next = flags[index + 1];
  return next && !next.startsWith('--') ? next : diagnosticBundleFileName(Date.now());
}

function writeDiagnosticExport(target: string, report: Awaited<ReturnType<typeof runDoctor>>, dataDir: string): void {
  const sections: Record<string, unknown> = {};
  try {
    const store = new MemoryStore({ dataDir });
    try {
      const now = Date.now();
      sections.deliveryLedger = store.getSendLedger().getDiagnosticsSummary();
      sections.inboundArchive = store.getWebhookArchive().summary(now);
      sections.inboundJobs = { failed: store.getInboundJobLedger().failedCount() };
      sections.storageTables = store.getTableSizeBreakdown();
    } finally {
      store.close();
    }
  } catch (error) {
    sections.storage = { status: 'unavailable', reason: error instanceof Error ? error.message : 'unknown' };
  }
  const transport = (process.env.WHATSAPP_TRANSPORT ?? 'baileys').trim().toLowerCase() === 'meta-cloud' ? 'meta-cloud' : 'baileys';
  let runtimeProfile: string | undefined;
  let capabilities: ReturnType<typeof capabilityMatrix> | undefined;
  try {
    const profile = resolveRuntimeProfile();
    runtimeProfile = profile.name;
    capabilities = capabilityMatrix(profile, transport);
  } catch (error) {
    sections.runtimeProfile = { status: 'invalid', reason: error instanceof Error ? error.message : 'unknown' };
  }
  const bundle = buildDiagnosticBundle({
    appVersion: readAppVersion(),
    bunVersion: Bun.version,
    platform: `${process.platform}-${process.arch}`,
    runtimeProfile,
    transport,
    generatedAt: Date.now(),
    env: process.env,
    doctor: report,
    capabilities,
    sections,
  });
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  if (target === '-') {
    process.stdout.write(text);
    return;
  }
  writeFileSync(target, text, { mode: 0o600 });
  console.log(`\n📦 Redacted diagnostic bundle written to ${target}. Nothing was uploaded.`);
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
  const llmProvider = createLlmProvider(process.env);
  const mcpManager = new McpClientManager();
  await mcpManager.initialize();
  const agent = new ModeratorAgent(llmProvider, memory, { mcpClientManager: mcpManager });
  llmProvider.setUnifiedModel(() => agent.getPersona().model);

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

/** #201: tail the running agent's event stream; message text and pairing material never print. */
async function eventsCommand(flags: string[]) {
  const sinceIndex = flags.indexOf('--since');
  const since = sinceIndex === -1 ? undefined : flags[sinceIndex + 1];
  if (sinceIndex !== -1 && !since) {
    console.error('Usage: bun run cli events [--since <id>] [--all]');
    process.exitCode = 1;
    return;
  }
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const error = await tailEvents({
    address: localOwnerAddress(process.env),
    token: process.env.AGENT_DASHBOARD_TOKEN?.trim() || undefined,
    ...(since ? { since } : {}),
    all: flags.includes('--all'),
    write: (line) => console.log(`${new Date().toISOString()} ${line}`),
    signal: controller.signal,
  });
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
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

function appVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const version: unknown = typeof pkg === 'object' && pkg !== null ? Reflect.get(pkg, 'version') : undefined;
  return typeof version === 'string' ? version : 'unknown';
}

/** #249: an online snapshot of the data directory into a new folder. */
function backup(options: string[]) {
  const outFlag = options.indexOf('--out');
  const out = outFlag >= 0 ? options[outFlag + 1] : undefined;
  if (outFlag >= 0 && (!out || out.startsWith('--'))) {
    console.log('Usage: bun run cli backup [--out <folder>] [--no-session]');
    process.exitCode = 1;
    return;
  }
  const includeSession = !options.includes('--no-session');
  // Milliseconds keep two backups started in the same second apart.
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  if (!out) mkdirSync('backups', { recursive: true });
  const outDir = resolve(out ?? join('backups', `wa-backup-${stamp}`));
  const manifest = createBackup({ dataDir: resolveDataDir(), outDir, appVersion: appVersion(), includeSession });
  const bytes = manifest.entries.reduce((sum, entry) => sum + entry.bytes, 0);
  console.log(`Backed up ${manifest.entries.length} files (${bytes} bytes) to ${outDir}`);
  if (!out) console.log('In a container, pass --out on a mounted volume, or the backup goes when the container does.');
  if (manifest.entries.some((entry) => entry.path.startsWith(`data/${DATA_DIRECTORIES.session.dir}/`))) {
    console.log('This backup holds the WhatsApp session keys: anyone who has it can use the number. Keep it private, or run with --no-session.');
  }
}

/** #249: restore a backup folder into an empty data directory. */
function restore(options: string[]) {
  const archiveDir = options[0];
  if (!archiveDir) {
    console.log('Usage: bun run cli restore <backup folder>');
    process.exitCode = 1;
    return;
  }
  const dataDir = resolveDataDir();
  const { files, manifest, uncheckedStores } = restoreBackup({ archiveDir, dataDir, supportedVersions: supportedSchemaVersions });
  console.log(`Restored ${files} files from a ${manifest.appVersion} backup into ${dataDir}`);
  if (uncheckedStores.length > 0) {
    console.log(`Not checked before restore (opened on first use, checked then): ${uncheckedStores.join(', ')}`);
  }
  if (!manifest.includesSession) console.log('The backup had no WhatsApp session; pair the number again with: bun run cli pair');
}

function total(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

const CONTACT_USAGE = 'Usage: bun run cli contact export <phone> [--out <file>] | contact delete <phone> --yes | contact duplicates | contact merge <sourceChatId> <survivorChatId> [--yes] | contact backfill [--apply --yes] [--batch N]';

/** #414: dedupe tooling — list possible duplicates, preview/apply a merge, or backfill canonical chat ids. */
function contactDedupe(options: string[]): boolean {
  const [action] = options;
  if (action !== 'duplicates' && action !== 'merge' && action !== 'backfill') return false;
  const memory = new MemoryStore({ dataDir: resolveDataDir() });
  const crm = memory.getCrmStore();
  try {
    if (action === 'duplicates') {
      const groups = findDuplicateGroups(memory);
      console.log(JSON.stringify({ groups }, null, 2));
      console.log(`${groups.length} possible-duplicate group(s). Preview a merge with: bun run cli contact merge <sourceChatId> <survivorChatId>`);
      return true;
    }
    if (action === 'backfill') {
      const apply = options.includes('--apply');
      if (apply && !options.includes('--yes')) {
        console.log('Backfill apply rewrites legacy chat ids to canonical form. Run it again with --apply --yes, or without --apply for a dry-run report.');
        process.exitCode = 1;
        return true;
      }
      const batchFlag = options.indexOf('--batch');
      const batchSize = batchFlag >= 0 ? Number(options[batchFlag + 1]) : undefined;
      let cursor: string | undefined;
      let renamed = 0;
      let phoneFieldsFixed = 0;
      let report = applyPhoneBackfill(memory, crm, { dryRun: !apply, batchSize, cursor, actor: 'cli' });
      renamed += report.renamed;
      phoneFieldsFixed += report.phoneFieldsFixed;
      for (let guard = 0; !report.done && guard < 10000; guard += 1) {
        if (!apply) break;
        cursor = report.nextCursor;
        report = applyPhoneBackfill(memory, crm, { dryRun: false, batchSize, cursor, actor: 'cli' });
        renamed += report.renamed;
        phoneFieldsFixed += report.phoneFieldsFixed;
      }
      console.log(JSON.stringify({ ...report, renamed, phoneFieldsFixed }, null, 2));
      console.log(apply
        ? `Backfill applied: ${renamed} chat id(s) canonicalized, ${phoneFieldsFixed} phone field(s) fixed, ${report.collisions.length} collision(s) left for deliberate merges.`
        : `Dry run: ${report.renamable.length} rename(s) and ${report.phoneFieldFixes.length} phone fix(es) pending, ${report.collisions.length} collision(s) need deliberate merges.`);
      return true;
    }
    const [, sourceChatId, survivorChatId] = options;
    if (!sourceChatId || !survivorChatId) {
      console.log(CONTACT_USAGE);
      process.exitCode = 1;
      return true;
    }
    // #463: attribution carries across the merge for every brand that
    // recorded touches; the CLI has no single runtime brand, so it previews
    // and carries per brand from the attribution store when one exists.
    const attributionPath = dataFilePath('attribution', resolveDataDir());
    const attribution = attributionPath !== ':memory:' && existsSync(attributionPath)
      ? new AttributionStore({ dbPath: attributionPath }) : undefined;
    try {
      if (!options.includes('--yes')) {
        const plan = planContactMerge(memory, crm, { sourceChatId, survivorChatId });
        const attributionPreviews = attribution
          ? attribution.listBrandIds().map((brandId) => Object.assign(
            { brandId }, attribution.previewAttributionCarry(brandId, sourceChatId, survivorChatId)
          ))
          : undefined;
        console.log(JSON.stringify({ dryRun: true, ...plan, ...(attributionPreviews ? { attributionPreviews } : {}) }, null, 2));
        console.log('Dry run only. Apply with: bun run cli contact merge <sourceChatId> <survivorChatId> --yes');
        return true;
      }
      const keyFlag = options.indexOf('--idempotency-key');
      const result = applyContactMerge(memory, crm, {
        sourceChatId,
        survivorChatId,
        acknowledgeAmbiguous: options.includes('--acknowledge-ambiguous'),
        idempotencyKey: keyFlag >= 0 ? options[keyFlag + 1] : undefined,
        actor: 'cli',
      });
      const attributionCarries = attribution && !result.alreadyMerged
        ? attribution.listBrandIds().map((brandId) => Object.assign(
          { brandId }, attribution.carryAttributionOnMerge(brandId, sourceChatId, survivorChatId)
        ))
        : undefined;
      console.log(JSON.stringify({ ...result, ...(attributionCarries ? { attributionCarries } : {}) }, null, 2));
      console.log(result.alreadyMerged
        ? `Already merged (audit ${result.audit.id}); nothing changed.`
        : `Merged ${sourceChatId} into ${survivorChatId} (audit ${result.audit.id}).`);
      return true;
    } finally {
      attribution?.close();
    }
  } catch (error) {
    if (error instanceof ContactMergeError) {
      console.error(`contact ${action} refused (${error.code}): ${error.message}`);
    } else {
      console.error(`contact ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = 1;
    return true;
  } finally {
    memory.close();
  }
}

/** #249: one contact's data, exported to a private JSON file or erased with an audit row. */
/** The first word after the action that is neither a flag nor the value of --out. */
function contactPhone(options: string[]): string | undefined {
  return options.slice(1).find((word, index, rest) => !word.startsWith('--') && rest[index - 1] !== '--out');
}

async function contact(options: string[]) {
  if (contactDedupe(options)) return;
  const [action] = options;
  const phone = contactPhone(options);
  if (!phone || (action !== 'export' && action !== 'delete')) {
    console.log(CONTACT_USAGE);
    process.exitCode = 1;
    return;
  }
  const dataDir = resolveDataDir();
  if (action === 'export') {
    const outFlag = options.indexOf('--out');
    const out = outFlag >= 0 ? options[outFlag + 1] : undefined;
    if (outFlag >= 0 && (!out || out.startsWith('--'))) {
      console.log(CONTACT_USAGE);
      process.exitCode = 1;
      return;
    }
    const target = resolve(out ?? `contact-export-${Date.now()}.json`);
    const result = exportContact({ dataDir, phone });
    // 'wx' refuses an existing file; the export holds the contact's messages, so it is private.
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const rows = Object.values(result.tables).reduce((sum, tables) => sum + Object.values(tables).reduce((n, list) => n + list.length, 0), 0);
    console.log(`Exported ${rows} rows about ${result.contact.phone} to ${target}`);
    if (result.unclassified.length > 0) console.log(`Not checked (unknown tables): ${result.unclassified.join(', ')}`);
    return;
  }
  if (!options.includes('--yes')) {
    console.log(`This deletes every message, draft and record about ${phone} and cannot be undone. Run it again with --yes.`);
    process.exitCode = 1;
    return;
  }
  const result = eraseContact({ dataDir, phone });
  console.log(`Deleted ${plural(total(result.removed), 'row')}. Took the text and number out of ${plural(total(result.wiped), 'sent message')}.`);
  console.log(
    `Removed ${plural(result.sessionFiles, 'session key file')}, edited ${plural(result.notebooks, 'notebook')}, cleared ${plural(total(result.cleared), 'shared record')}, kept ${plural(total(result.kept), 'opt-out')}.`
  );
  console.log(`Audit: erasure of contact ${result.contactHash.slice(0, 16)}... recorded.`);
  if (result.unclassified.length > 0) console.log(`Not checked (unknown tables): ${result.unclassified.join(', ')}`);
  const mirror = resolveLearningMirror();
  if (mirror.mode === 'mirror' && mirror.databaseUrl) {
    const { PostgresLearningStore } = await import('./persistence/postgres/learning-store');
    const brandId = process.env.AGENT_AUTOPILOT_BRAND_ID ?? 'default';
    const edited = await scrubLearningMirror(new PostgresLearningStore({ databaseUrl: mirror.databaseUrl }), [brandId], result.keys);
    console.log(`Edited ${plural(edited, 'notebook')} in the Postgres learning mirror.`);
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

async function archiveCommand(argv: string[]) {
  const dataDir = resolveDataDir();
  const store = new MemoryStore({ dataDir });
  try {
    const archive = store.getWebhookArchive();
    const ledger = store.getInboundJobLedger();
    const [sub, id] = argv;
    if (sub === 'requeue') {
      if (!id) {
        console.error('Usage: bun run cli archive requeue <row-id>');
        process.exitCode = 1;
        return;
      }
      const requeued = archive.requeue(id, Date.now());
      console.log(requeued
        ? `Requeued ${id}; the running agent replay sweep will re-drive it.`
        : `Archive row ${id} not found or not requeueable.`);
      if (!requeued) process.exitCode = 1;
      return;
    }
    if (sub === 'requeue-job') {
      if (!id) {
        console.error('Usage: bun run cli archive requeue-job <chatId:messageId>');
        process.exitCode = 1;
        return;
      }
      const job = ledger.requeue(id, Date.now());
      console.log(job
        ? `Requeued inbound job ${id}; the recovery sweep will re-drive it.`
        : `Inbound job ${id} not found or not failed.`);
      if (!job) process.exitCode = 1;
      return;
    }
    if (sub === 'list') {
      for (const row of archive.list(20)) {
        console.log(`${row.id} ${row.provider} ${row.status} attempts=${row.attempts} reason=${row.reasonCode ?? '-'} received=${new Date(row.receivedAt).toISOString()}`);
      }
      for (const job of ledger.listByState('failed', 20)) {
        console.log(`job ${job.id} failed attempts=${job.attemptCount} error=${job.lastError ?? '-'}`);
      }
      return;
    }
    console.log(JSON.stringify({
      archive: archive.summary(Date.now()),
      failedInboundJobs: ledger.failedCount()
    }, null, 2));
  } finally {
    store.close();
  }
}

/** #226: install, upgrade and rollback drills on throwaway directories; #202: the crash drill. */
async function drillsCommand(flags: string[]) {
  const names: DrillName[] = ['clean-install', 'upgrade', 'rollback', 'crash', 'mode-rollback', 'second-owner'];
  const requested = flags.find((flag) => !flag.startsWith('--')) ?? 'all';
  const selected = requested === 'all' ? names : names.filter((name) => name === requested);
  if (selected.length === 0) {
    console.log('Usage: bun run cli drills [clean-install|upgrade|rollback|crash|mode-rollback|second-owner|all] [--keep]');
    process.exitCode = 1;
    return;
  }
  const keep = flags.includes('--keep');
  const runners = {
    'clean-install': runCleanInstallDrill,
    upgrade: runUpgradeDrill,
    rollback: runRollbackDrill,
    crash: runCrashDrill,
    'mode-rollback': runModeRollbackDrill,
    'second-owner': runSecondOwnerDrill,
  } as const;
  let failed = false;
  for (const name of selected) {
    const report = await runners[name]({ keep, appVersion: appVersion() });
    console.log(formatDrillReport(report));
    if (keep) console.log(`  work directory kept: ${report.workDir}`);
    if (!report.ok) failed = true;
  }
  if (failed) process.exitCode = 1;
}

const MIGRATE_USAGE = 'Usage: bun run cli migrate-account <account id> --work <folder> [--apply]';

/**
 * #220: move this DATA_DIR into a registered account's folder. Without --apply it only prints the
 * plan and writes nothing; with --apply it runs the journaled phases, and rerunning with the same
 * --work folder resumes after an interruption.
 */
function migrateAccountCommand(flags: string[]) {
  const accountId = flags.find((flag) => !flag.startsWith('--'));
  const workIndex = flags.indexOf('--work');
  const workDir = workIndex >= 0 ? flags[workIndex + 1] : undefined;
  const registryDir = process.env.WA_ACCOUNT_REGISTRY_DIR?.trim();
  if (!accountId || !workDir || workDir.startsWith('--')) {
    console.log(MIGRATE_USAGE);
    process.exitCode = 1;
    return;
  }
  if (!registryDir) {
    console.error('migrate-account needs WA_ACCOUNT_REGISTRY_DIR, the shared account registry');
    process.exitCode = 1;
    return;
  }
  const registry = openAccountRegistry(registryDir);
  const sourceDataDir = resolveDataDir();
  if (!flags.includes('--apply')) {
    const plan = planAccountMigration({ registry, accountId, sourceDataDir });
    console.log(JSON.stringify(plan, null, 2));
    console.log(plan.blockers.length === 0 ? 'Dry run only; nothing was written. Stop the agent, then rerun with --apply.' : `Blocked: ${plan.blockers.join(', ')}`);
    if (plan.blockers.length > 0) process.exitCode = 1;
    return;
  }
  const outcome = runAccountMigration({
    registry, accountId, sourceDataDir, workDir: resolve(workDir), appVersion: appVersion(), supportedVersions: supportedSchemaVersions, now: () => Date.now(),
  });
  if (outcome.ok) {
    console.log(outcome.ranPhases.length === 0 ? 'This migration was already complete.' : `Ran: ${outcome.ranPhases.join(', ')}`);
    console.log(`Start the account process with DATA_DIR=${outcome.journal.targetDataDir} and WA_ACCOUNT_ID=${accountId}. The old folder is untouched for rollback.`);
    return;
  }
  console.error(outcome.reason === 'blocked' ? `Blocked: ${outcome.blockers.join(', ')}` : `${outcome.reason}: ${outcome.detail}`);
  process.exitCode = 1;
}

/**
 * #220: the pilot checklist gate. Runs every drill, a migration rehearsal and the pairing-approval
 * check on throwaway data, writes the evidence bundle, and records a sign-off only on all green.
 */
async function pilotCheckCommand(flags: string[]) {
  const outIndex = flags.indexOf('--out');
  const signIndex = flags.indexOf('--signoff');
  const out = outIndex >= 0 ? flags[outIndex + 1] : undefined;
  const signoffBy = signIndex >= 0 ? flags[signIndex + 1] : undefined;
  if (!out || out.startsWith('--') || (signIndex >= 0 && (!signoffBy || signoffBy.startsWith('--')))) {
    console.log('Usage: bun run cli pilot-check --out <folder> [--signoff "<name>"]');
    process.exitCode = 1;
    return;
  }
  const evidence = await runPilotGate({
    appVersion: appVersion(),
    now: () => Date.now(),
    signoffBy,
    drills: {
      'clean-install': runCleanInstallDrill,
      upgrade: runUpgradeDrill,
      rollback: runRollbackDrill,
      crash: runCrashDrill,
      'mode-rollback': runModeRollbackDrill,
      'second-owner': runSecondOwnerDrill,
    },
  });
  const path = writePilotEvidence(resolve(out), evidence);
  console.log(formatPilotEvidence(evidence));
  console.log(`Evidence written to ${path}`);
  if (!evidence.passed) process.exitCode = 1;
}

const CLI_COMMANDS = new Set(['fast-decisions', 'archive', 'contact', 'claims', 'backup', 'restore', 'doctor', 'drills', 'migrate-account', 'pilot-check', 'templates', 'simulate', 'pair', 'db', 'events']);

/** #205 slice 3: every CLI command runs through the shared execution gate. */
function cliAuthorized(name: string): boolean {
  const dataDir = resolveDataDir();
  const principal = cliPrincipal({
    processUid: process.getuid?.(),
    dataDirUid: existsSync(dataDir) ? statSync(dataDir).uid : undefined,
  });
  const decision = authorizeExecution(principal, { surface: 'cli', command: name });
  if (decision.allowed) return true;
  console.error(`${name} refused: ${decision.message}`);
  process.exitCode = 1;
  return false;
}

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
  case 'migrate-account':
    try {
      migrateAccountCommand(args);
    } catch (error) {
      console.error(`migrate-account failed: ${error instanceof Error ? error.message : String(error)}`);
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
    // Help and no command succeed; a mistyped command must fail so scripts notice.
    if (command && !['help', '--help', '-h'].includes(command)) {
      console.error(`Unknown command: ${command}`);
      process.exitCode = 1;
    }
    console.log(`
Fable Agentic WhatsApp CLI
Usage:
  bun run cli doctor [--preflight] [--strict] [--export [file|-]]
                                     Install preflight plus live readiness; exits 1 on any failure
  bun run cli templates [list|sync]  Show or refresh synced Meta template approval statuses
  bun run cli simulate "<text>"      Test Gemini moderator response from CLI
  bun run cli pair [phone]           Initiate WhatsApp companion pairing
  bun run cli events [--since <id>] [--all]
                                     Tail the running agent's messages, receipts and connection state
  bun run cli db status              Show the schema version of each data file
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
  bun run dev                        Start full web server + agent engine
  bun run mcp                        Start Model Context Protocol stdio server
`);
}
