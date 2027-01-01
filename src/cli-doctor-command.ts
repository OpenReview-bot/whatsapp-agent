import { resolveGeminiProviderConfig } from './ai/provider-config';
import { MemoryStore } from './domain/memory-store';
import { resolveDataDir } from './domain/data-dir';
import { probeEgressProxy } from './transport/egress-proxy';
import { isPairedCreds } from './transport/paired-creds';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatDoctorReport, runDoctor, verifyBaileysPatch, verifyOfflineDrain } from './doctor';
import {
  buildDiagnosticBundle,
  diagnosticBundleFileName,
  readAppVersion,
} from './observability/diagnostic-bundle';
import { capabilityMatrix, resolveRuntimeProfile } from './runtime-profile';
import { templateSendBlockReason } from './domain/meta-template-lifecycle';
import { MetaCloudApi } from './transport/meta-cloud-api';
import { RECYCLE_WINDOW_MS, evaluateMuteSignal } from './transport/mute-signal';
import { McpClientManager, type McpClientManagerOptions } from './mcp/client-manager';
import { describeError, logEvent } from './observability/safe-log';
import { DATA_DIRECTORIES, dataFilePath } from './persistence/sqlite/data-files';
import {
  readConsentedRosterOwnerSummaries,
} from './agent/team-coordinator/production-participant-authorization';
import { openReadOnlyDatabase } from './persistence/sqlite/datastore';
import { buildGcloudEnv } from './spawn-env';
import { probeOwner } from './observability/owner-probe';
import { EMBEDDED_SIGNUP_FIELDS, resolveMetaCloudConfig } from './transport/meta-cloud-config';

/** The doctor CLI command: environment, model and datastore checks with an optional diagnostics export. */

export function runGcloud(gcloudArgs: string[]) {
  const proc = Bun.spawn(['gcloud', ...gcloudArgs], { stdout: 'pipe', stderr: 'pipe', timeout: 15_000, killSignal: 'SIGKILL', env: buildGcloudEnv() });
  return Promise.all([Bun.readableStreamToText(proc.stdout), proc.exited]);
}

/** The runtime's resolved provider; an invalid value is passed through so `doctor` reports it instead of crashing. */
export function doctorModelProvider(): string | undefined {
  try {
    return resolveGeminiProviderConfig(process.env).provider;
  } catch {
    return process.env.GEMINI_PROVIDER;
  }
}

/** Probes static and SQLite-stored external MCP connections, cleaning up handles on exit. */
export async function probeExternalMcp(options: {
  dataDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  configPath?: string;
} = { dataDir: resolveDataDir() }) {
  const env = options.env ?? process.env;
  let store: MemoryStore | undefined;
  try {
    store = new MemoryStore({ dataDir: options.dataDir });
  } catch (err) {
    logEvent('warn', 'doctor_mcp_store_unavailable', { error: describeError(err) });
  }
  const brandId = env.AGENT_AUTOPILOT_BRAND_ID?.trim();
  const mcpOptions: McpClientManagerOptions = { env };
  if (options.configPath) mcpOptions.configPath = options.configPath;
  if (brandId) mcpOptions.brandId = brandId;
  if (store) mcpOptions.store = store.getMcpConnectionStore();
  const mcp = new McpClientManager(mcpOptions);
  try {
    await mcp.initialize();
    return mcp.getHealthReport();
  } finally {
    await mcp.shutdown();
    store?.close();
  }
}

export async function doctor(flags: string[]) {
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
    metaCloudSavedFields: () => resolveMetaCloudConfig({ dataDir }).source === 'embedded_signup' ? EMBEDDED_SIGNUP_FIELDS : [],
    metaPhoneHealth: async () => new MetaCloudApi({ config: resolveMetaCloudConfig({ dataDir }).config }).fetchPhoneHealth(),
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
    checkExternalMcp: () => probeExternalMcp({ dataDir, env: process.env })
  }, { preflightOnly, strict: flags.includes('--strict') });
  if (exportTarget !== '-') console.log(formatDoctorReport(report, { preflightOnly }));
  if (exportTarget !== undefined) writeDiagnosticExport(exportTarget, report, dataDir);
  process.exitCode = report.exitCode;
}

/** #212: `--export [path|-]`; absent means no export, a bare flag means a timestamped file here. */
export function exportFlagTarget(flags: string[]): string | undefined {
  const inline = flags.find((flag) => flag.startsWith('--export='));
  if (inline) return inline.slice('--export='.length) || diagnosticBundleFileName(Date.now());
  const index = flags.indexOf('--export');
  if (index === -1) return undefined;
  const next = flags[index + 1];
  return next && !next.startsWith('--') ? next : diagnosticBundleFileName(Date.now());
}

export function writeDiagnosticExport(target: string, report: Awaited<ReturnType<typeof runDoctor>>, dataDir: string): void {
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
