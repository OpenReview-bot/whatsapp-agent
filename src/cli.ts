import { createLlmProvider } from './ai/provider-config';
import { ModeratorAgent } from './ai/moderator-agent';
import { createPointInTimeMemoryView, MemoryStore } from './domain/memory-store';
import { resolveDataDir, resolveDataPath } from './domain/data-dir';
import { WhatsAppSocketClient } from './transport/whatsapp-socket';
import { resolveEgressProxyConfig } from './transport/egress-proxy';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  syncMetaTemplateLifecycle,
  templateSendBlockReason,
} from './domain/meta-template-lifecycle';
import { MetaCloudApi } from './transport/meta-cloud-api';
import { resolveRuntimeDatastore } from './persistence/postgres/runtime-selection';
import { McpClientManager } from './mcp/client-manager';
import { collectSchemaStatus, formatSchemaStatus } from './persistence/sqlite/db-status';
import { DATA_DIRECTORIES } from './persistence/sqlite/data-files';
import { createBackup, restoreBackup } from './persistence/backup';
import {
  formatDrillReport,
  runCleanInstallDrill,
  runRollbackDrill,
  runUpgradeDrill,
  type DrillName,
} from './persistence/install-drills';
import { supportedSchemaVersions } from './persistence/supported-versions';
import { claimBackfillStatus, runClaimGateBackfill } from './domain/claim-gate-backfill';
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
import { contact } from './cli-contact-command';
import { doctor } from './cli-doctor-command';

resolveRuntimeDatastore();

const [command, ...args] = process.argv.slice(2);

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
