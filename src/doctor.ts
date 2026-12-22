import { createLlmProvider, resolveGeminiProviderConfig, resolveLlmProviderConfig } from './ai/provider-config';
import { createHostDraftProvider, probeVertexDraftToken } from './ai/providers/vertex-draft-host';
import { resolveTtsSelection } from './ai/providers/speech';
import { resolveVoiceSampleStoreKey } from './ai/voice-sample-store';
import type { GoogleTokenFetch } from './ai/providers/google-access-token';
import { resolveRetentionPolicy } from './persistence/retention-policy';
import { formatMessagingLimit, metaNextActionText, type MetaPhoneHealth } from './transport/meta-error';
import { MetaCloudTransportError } from './transport/meta-cloud-api';
import { resolveHostPinningConfig } from './server/host-pinning';
import { resolveMediaS3Config } from './domain/media-object-store';
import {
  describeEgressProxy,
  resolveEgressProxyConfig,
  type EgressProxyConfig,
  type EgressProxyProbeResult,
} from './transport/egress-proxy';

import type { OwnerProbe } from './observability/owner-probe';
import { resolveRuntimeMode } from './runtime-mode';

export type CheckLevel = 'pass' | 'warn' | 'fail';
export interface DoctorCheck {
  id: string;
  section: 'preflight' | 'live';
  level: CheckLevel;
  label: string;
  detail?: string;
}

export interface DoctorProbes {
  bunVersion: string;
  env: Record<string, string | undefined>;
  /** Opens the local chat store; throws when unusable. Returns the indexed chat count. */
  openStorage: () => number;
  /** True when the web cockpit build exists. */
  uiBuilt: () => boolean;
  /** Resolves true when the active gcloud account can mint a token and a project is set. Rejects with the cause otherwise. */
  gcloudAuthenticated: () => Promise<boolean>;
  /** True when a paired Baileys session is saved. */
  sessionPaired: () => boolean;
  /** #201 slice 1: the running agent's live state from its readiness endpoint; absent means not probed. */
  ownerProbe?: () => Promise<OwnerProbe>;
  /** Verifies SQLite writeability and commit capability; false means the write did not commit. */
  testStorageWrite?: () => boolean;
  /** Verifies Baileys connection validator patch is applied */
  baileysPatched?: () => boolean;
  /** WA-011: verifies a configured GEMINI_API_KEY against the model API; false means rejected. */
  verifyModelKey?: () => Promise<boolean>;
  /** #258 slice 6: transport for the Vertex draft mount token-exchange probe; absent means configuration is reported without a live exchange. */
  vertexDraftFetch?: GoogleTokenFetch;
  /** Optional external MCP client health check (returns empty array when unconfigured). */
  checkExternalMcp?: () => Promise<Array<{ name: string; status: string; toolCount: number; lastError?: string }>>;
  /** #461: per-binding calendar credential health (static env presence or OAuth refresh exchange); never carries token material. */
  checkCalendarBindings?: () => Promise<Array<{
    providerId: string; kind: string; mode: string; state: string; detail: string;
  }>>;
  /** #461: reminder channel readiness (env-name resolution + enabled services); never carries secret values. */
  checkReminderChannels?: () => Promise<{
    emailConfigured: boolean; smsConfigured: boolean; servicesEnabled: number;
    whatsappConfigured?: boolean;
    smsInboundConfigured?: boolean; emailUnsubscribeConfigured?: boolean;
    /** #461 remainder: out-of-window template readiness on the Meta transport. */
    whatsappTemplateConfigured?: boolean; whatsappTemplateSendable?: boolean;
  } | null>;
  /** #461 remainder: booking payment slot readiness (env-name resolution); never carries secret values. */
  checkBookingPayments?: () => Promise<{
    configured: boolean; checkoutResolvable: boolean; webhookConfigured: boolean;
    servicesWithTerms: number; refundsPending: number; balancesOverdue?: number;
  } | null>;
  /** #452: local database and per-table sizes for the retention size warning. */
  storageSize?: () => StorageSizeProbe;
  /** #413: reads Meta phone quality + messaging tier; only consulted in meta-cloud mode with complete variables. */
  metaPhoneHealth?: () => Promise<MetaPhoneHealth>;
  /** #451: durable transport liveness snapshot; undefined when storage is unavailable. */
  transportHealth?: () => {
    state: string;
    mute: boolean;
    alertActive: boolean;
    episodeAgeMs: number;
    recycleAttemptsInWindow: number;
  } | undefined;
  /** #453: durable CRM webhook alert counts; undefined when storage is unavailable. */
  webhookAlerts?: () => {
    active: number;
    acknowledged: number;
    oldestActiveAgeMs?: number;
  } | undefined;
  /** #494: tunnels to the WhatsApp endpoint through the configured egress proxy; only consulted in baileys mode with a valid proxy config. */
  egressProxyProbe?: (config: EgressProxyConfig) => Promise<EgressProxyProbeResult>;
  /** #580: history coverage rollup; undefined when storage is unavailable. */
  historyCoverage?: () => {
    totalChats: number;
    chatsWithMessages: number;
    complete: number;
    partial: number;
    unknown: number;
    totalMessages: number;
    oldestCoverageAt?: number;
    gapChatIds: string[];
    gapCount: number;
  } | undefined;
  /** #504: Chatwoot bridge health; undefined when storage is unavailable. */
  chatwootHealth?: () => {
    enabled: boolean;
    configured: boolean;
    pausedReason?: string;
    dead: number;
    pending: number;
    unmappedAssignments: number;
    /** #504 final: snoozes past expiry that the drain has not reopened. */
    overdueSnoozes: number;
    lastSyncAt?: number;
  } | undefined;
  /** #258 slice 12: per-owner consented-roster partitions; undefined when the coordinator host store is unavailable. */
  consentedRosterOwners?: () => Array<{
    ownerId: string; projects: number; enrolledMembers: number; auditRows: number;
  }> | undefined;
  /** #417: synced Meta template lifecycle summary; undefined when storage is unavailable. */
  metaTemplateHealth?: () => {
    lastSyncAt?: number;
    total: number;
    nonSendable: Array<{ name: string; language: string; status: string }>;
  } | undefined;
  /** #297: recorded draft-outcome tally; undefined when storage is unavailable. */
  draftOutcomes?: () => {
    decisions: number;
    decided: number;
    pending: number;
    acceptanceRate: number | null;
    calibrationReadyIntents: number;
    /** #297 slice 1c: shadow-calibration candidate tally at the readout target. */
    shadowCandidateIntents?: number;
    shadowGlobalCandidate?: number | null;
    shadowTargetErrorRate?: number;
  } | undefined;
}

/** #452: the size facts the doctor's retention warning is computed from. */
export interface StorageSizeProbe {
  dbSizeBytes: number;
  freelistBytes: number;
  pageCount: number;
  tables: ReadonlyArray<{ name: string; bytes: number; rows: number }>;
}

/**
 * WA-011: both patch targets must be present — the passive flag alone passes
 * even when the lidDbMigrated removal never landed.
 */
export function verifyBaileysPatch(validatorSource: string): boolean {
  const passivePatched = /passive:\s*false,\s*pull:\s*true,/.test(validatorSource);
  const lidRemoved = /\/\*\s*lidDbMigrated removed\s*\*\//.test(validatorSource);
  const lidStillPresent = /lidDbMigrated:\s*false/.test(validatorSource);
  return passivePatched && lidRemoved && !lidStillPresent;
}

/**
 * FL-057: the offline queue must drain fully. Since Baileys 7.2.x upstream
 * loops OFFLINE_BATCH_SIZE batches until the CB:ib,,offline end marker, so
 * the runtime check verifies that loop (or the legacy dynamic-count patch
 * on a downgraded tree) instead of a rewritten count. Keep these markers
 * in sync with the drain guard in patch-baileys.mjs.
 */
export function verifyOfflineDrain(socketSource: string): boolean {
  const upstreamLoop =
    /requestOfflineBatch/.test(socketSource) &&
    /noteOfflineStanza\(frame\)/.test(socketSource) &&
    /offlineCatchUpActive/.test(socketSource) &&
    /CB:ib,,offline_preview/.test(socketSource) &&
    /CB:ib,,offline'/.test(socketSource);
  const legacyDynamicCount = /offline_batch.*offline_preview/.test(socketSource);
  return upstreamLoop || legacyDynamicCount;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  failures: number;
  warnings: number;
  preflightOk: boolean;
  liveReady: boolean;
  exitCode: 0 | 1;
}

// #400: Baileys 7.3 refuses a socket agent (the #494 egress proxy) below Bun 1.4.4.
const MIN_BUN: [number, number, number] = [1, 4, 4];
const META_VARS = [
  'META_CLOUD_GRAPH_VERSION', 'META_CLOUD_PHONE_NUMBER_ID', 'META_CLOUD_BUSINESS_ACCOUNT_ID',
  'META_CLOUD_ACCESS_TOKEN', 'META_CLOUD_APP_SECRET', 'META_CLOUD_VERIFY_TOKEN',
  // createFableWhatsAppAgent throws at startup in meta-cloud mode without it.
  'AGENT_AUTOPILOT_BRAND_ID'
];

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** Environment text is printed to an operator terminal: drop control characters and cap length. */
function printable(value: string): string {
  return Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? '?' : ch;
  }).join('').slice(0, 64);
}

function bunAtLeast(version: string): boolean {
  const parts = version.split('.').map((n) => Number.parseInt(n, 10));
  if (!Number.isFinite(parts[0])) return false;
  for (let i = 0; i < MIN_BUN.length; i++) {
    const have = Number.isFinite(parts[i]) ? (parts[i] ?? 0) : 0;
    if (have !== MIN_BUN[i]) return have > (MIN_BUN[i] ?? 0);
  }
  return true;
}

/**
 * Install preflight (is this checkout runnable) is separate from live readiness (can it
 * actually answer customers now). Any failed check makes the exit code 1. Warnings do not,
 * unless `strict` is set.
 */
export async function runDoctor(probes: DoctorProbes, options: { preflightOnly?: boolean; strict?: boolean } = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  add(bunAtLeast(probes.bunVersion)
    ? { id: 'bun', section: 'preflight', level: 'pass', label: `Bun ${probes.bunVersion}` }
    : { id: 'bun', section: 'preflight', level: 'fail', label: `Bun ${probes.bunVersion} is older than ${MIN_BUN.join('.')}` });

  // #202: which process may own the WhatsApp session.
  try {
    add(resolveRuntimeMode(probes.env) === 'legacy'
      ? { id: 'runtime-mode', section: 'preflight', level: 'pass', label: 'Runtime mode: legacy (a standalone MCP runner may own the WhatsApp session; the attach gateway stays off)' }
      : { id: 'runtime-mode', section: 'preflight', level: 'pass', label: 'Runtime mode: owner (only the running agent opens the WhatsApp session)' });
  } catch (err) {
    add({ id: 'runtime-mode', section: 'preflight', level: 'fail', label: 'Unsupported WA_RUNTIME_MODE', detail: err instanceof Error ? err.message : String(err) });
  }

  try {
    const chats = probes.openStorage();
    add({ id: 'storage', section: 'preflight', level: 'pass', label: `Local storage opens (${chats} chats indexed)` });
    if (probes.testStorageWrite) {
      // WA-011: a probe that returns false means the write did not commit.
      const writable = Object.is(probes.testStorageWrite(), true);
      add(writable
        ? { id: 'storage-write', section: 'preflight', level: 'pass', label: 'Local storage is writable (WAL commit verified)' }
        : { id: 'storage-write', section: 'preflight', level: 'fail', label: 'Local storage write probe did not commit', detail: 'The write transaction returned false.' });
    }
  } catch (err) {
    add({ id: 'storage', section: 'preflight', level: 'fail', label: 'Local storage error', detail: err instanceof Error ? err.message : String(err) });
  }

  if (probes.storageSize) {
    // #452: size is a warning, never a failure — a large database still serves,
    // but the operator should hear about it before growth becomes an outage.
    try {
      const sizes = probes.storageSize();
      const policy = resolveRetentionPolicy(probes.env);
      const mb = formatMb;
      const oversized = sizes.tables.filter((t) => t.bytes > policy.tableWarnBytes).toSorted((a, b) => b.bytes - a.bytes);
      const dbOver = sizes.dbSizeBytes > policy.dbWarnBytes;
      const freelistOver = sizes.dbSizeBytes > 0
        && sizes.freelistBytes >= policy.freelistWarnMinBytes
        && sizes.freelistBytes / sizes.dbSizeBytes >= policy.freelistWarnRatio;
      if (oversized.length === 0 && !dbOver && !freelistOver) {
        add({ id: 'storage-size', section: 'preflight', level: 'pass', label: `Local storage size healthy (${mb(sizes.dbSizeBytes)})` });
      } else {
        const top = oversized[0];
        const label = top
          ? `Local storage is large: ${top.name} holds ${mb(top.bytes)}`
          : freelistOver
            ? `Local storage holds ${mb(sizes.freelistBytes)} of freed pages`
            : `Local storage is large: database holds ${mb(sizes.dbSizeBytes)}`;
        const details: string[] = [];
        if (oversized.length > 0 || dbOver) {
          const listed = oversized.slice(0, 3).map((t) => `${t.name} ${mb(t.bytes)} (${t.rows} rows)`).join(', ');
          details.push(`Retention sweeps run automatically every 6h; run one now with POST /api/db/retention/run, or widen WA_RETENTION_* windows deliberately.${listed ? ` Largest tables: ${listed}.` : ''}`);
        }
        if (freelistOver) {
          details.push(`Freed pages are ${Math.round((sizes.freelistBytes / sizes.dbSizeBytes) * 100)}% of the file; reclaim them with a vacuum: POST /api/db/retention/run with {"vacuum": true}.`);
        }
        add({ id: 'storage-size', section: 'preflight', level: 'warn', label, detail: details.join(' ') });
      }
    } catch (err) {
      add({ id: 'storage-size', section: 'preflight', level: 'warn', label: 'Local storage size could not be measured', detail: err instanceof Error ? err.message : String(err) });
    }
  }

  // #580: unproven history coverage is a warning, never a failure — the
  // store still serves, but search/memory silence may mean "never synced".
  if (probes.historyCoverage) {
    try {
      const coverage = probes.historyCoverage();
      if (!coverage || coverage.totalChats === 0) {
        add({ id: 'history-coverage', section: 'preflight', level: 'pass', label: 'History coverage: no chats stored yet' });
      } else if (coverage.gapCount === 0) {
        add({
          id: 'history-coverage', section: 'preflight', level: 'pass',
          label: `History coverage complete for all ${coverage.totalChats} chat(s) (${coverage.totalMessages} messages)`,
        });
      } else {
        add({
          id: 'history-coverage', section: 'preflight', level: 'warn',
          label: `History coverage unproven for ${coverage.gapCount} of ${coverage.totalChats} chat(s) (${coverage.partial} partial, ${coverage.unknown} unknown)`,
          detail: 'Older messages may exist that were never synced. Fetch them per chat with POST /api/chats/:chatId/history-backfill (or the whatsapp_fetch_older_history MCP tool); GET /api/history-coverage lists the gaps.',
        });
      }
    } catch (err) {
      add({ id: 'history-coverage', section: 'preflight', level: 'warn', label: 'History coverage could not be measured', detail: err instanceof Error ? err.message : String(err) });
    }
  }

  if (probes.baileysPatched) {
    const patched = probes.baileysPatched();
    add(patched
      ? { id: 'baileys-patch', section: 'preflight', level: 'pass', label: 'Baileys protocol patch verified' }
      : { id: 'baileys-patch', section: 'preflight', level: 'fail', label: 'Baileys protocol patch missing', detail: 'Run `bun patch-baileys.mjs`.' });
  }

  add(probes.uiBuilt()
    ? { id: 'ui', section: 'preflight', level: 'pass', label: 'Web cockpit build found (ui/dist)' }
    : { id: 'ui', section: 'preflight', level: 'warn', label: 'Web cockpit not built', detail: 'Run `bun run build` to serve the dashboard.' });

  // #494: an invalid egress proxy config is a preflight failure in
  // baileys mode — the socket refuses to connect rather than falling
  // back to direct egress, so the checkout is not runnable as configured.
  // The resolver's error text never echoes the raw value or credentials.
  const egressProxy = resolveEgressProxyConfig(probes.env);
  const doctorTransport = probes.env.WHATSAPP_TRANSPORT ?? 'baileys';
  if (doctorTransport === 'baileys' && egressProxy.kind === 'invalid') {
    add({ id: 'egress-proxy', section: 'preflight', level: 'fail', label: 'Egress proxy configuration is invalid', detail: `${egressProxy.error}. Fix WA_EGRESS_PROXY_URL or unset it; while a proxy is configured the socket never connects directly.` });
  }

  // #506: media object storage. Off is the default and healthy; a
  // half-set MEDIA_S3_* config fails because media would silently stay
  // local while the owner believes it is offloaded. Never echoes keys.
  const mediaS3 = resolveMediaS3Config(probes.env);
  if (mediaS3.status === 'invalid') {
    add({ id: 'media-storage', section: 'preflight', level: 'fail', label: 'Media object storage configuration is invalid', detail: `${mediaS3.reason}. Fix the MEDIA_S3_* variables or unset MEDIA_S3_BUCKET to keep media local.` });
  } else if (mediaS3.status === 'on') {
    add({ id: 'media-storage', section: 'preflight', level: 'pass', label: `Media mirrored to S3-compatible bucket "${mediaS3.config.bucket}"`, detail: 'Local cache stays the hot tier; evicted media restores from the bucket and downloads use 5-minute signed URLs.' });
  }

  if (!options.preflightOnly) {
    // #258: name the active LLM provider; an unknown LLM_PROVIDER fails with
    // the runtime resolver's teaching error instead of passing silently.
    let llmProviderConfig: ReturnType<typeof resolveLlmProviderConfig> | undefined;
    try {
      llmProviderConfig = resolveLlmProviderConfig(probes.env);
      add({ id: 'llm-provider', section: 'live', level: 'pass', label: `LLM provider: ${llmProviderConfig.providerId}` });
    } catch (err) {
      add({ id: 'llm-provider', section: 'live', level: 'fail', label: 'LLM provider configuration is invalid', detail: printable(err instanceof Error ? err.message : String(err)) });
    }
    // #258: an OpenAI-compatible selection authenticates against its own
    // endpoint configuration, never against Gemini credentials.
    const openaiCompatible = llmProviderConfig?.providerId === 'openai-compatible' ? llmProviderConfig.openaiCompatible : undefined;
    if (openaiCompatible) {
      const host = new URL(openaiCompatible.endpoint).host;
      add({
        id: 'model-auth',
        section: 'live',
        level: 'pass',
        label: `OpenAI-compatible endpoint configured: ${host} (model ${openaiCompatible.model})`,
        detail: openaiCompatible.apiKey
          ? 'OPENAI_COMPATIBLE_API_KEY is set (presence only; the key is verified by the first model call).'
          : 'Keyless loopback endpoint (local server).',
      });
    }
    // #258 slice 3: a Claude selection authenticates against its own
    // Anthropic configuration, never against Gemini credentials.
    const claude = llmProviderConfig?.providerId === 'claude' ? llmProviderConfig.claude : undefined;
    if (claude) {
      const host = new URL(claude.endpoint).host;
      add({
        id: 'model-auth',
        section: 'live',
        level: 'pass',
        label: `Claude endpoint configured: ${host} (model ${claude.model})`,
        detail: claude.apiKey
          ? 'ANTHROPIC_API_KEY is set (presence only; the key is verified by the first model call).'
          : 'Keyless loopback endpoint (local proxy).',
      });
    }
    // #258 slice 3: speech capability slots follow the provider selection —
    // transcription needs an audio-capable provider, TTS needs the Google
    // credential route. Unavailable slots warn; they never pass silently.
    if (llmProviderConfig) {
      const transcriptionAvailable = llmProviderConfig.providerId === 'gemini';
      add(transcriptionAvailable
        ? { id: 'speech-transcription', section: 'live', level: 'pass', label: 'Voice-note transcription available (Gemini audio input)' }
        : { id: 'speech-transcription', section: 'live', level: 'warn', label: `Voice-note transcription unavailable with LLM provider '${llmProviderConfig.providerId}'`, detail: 'Voice notes keep their honest placeholder label; select an audio-capable provider to transcribe them.' });
      // #258 slice 7: the TTS selection is its own axis — an explicit
      // OpenAI-compatible speech endpoint passes on its own configuration
      // (host + model, key presence only) and an invalid explicit
      // selection fails with the resolver's teaching error.
      try {
        const ttsSelection = resolveTtsSelection(probes.env);
        if (ttsSelection.provider === 'openai-compatible') {
          const host = new URL(ttsSelection.config.endpoint).host;
          add({
            id: 'speech-tts',
            section: 'live',
            level: 'pass',
            label: `Voice synthesis available (OpenAI-compatible TTS: ${host}, model ${ttsSelection.config.model}, streaming synthesis ${ttsSelection.config.streaming ? 'on' : 'off'})`,
            detail: ttsSelection.config.apiKey
              ? 'Speech endpoint API key is set (presence only; the key is verified by the first synthesis call). Stored designed voices and sample cloning are refused typed on this provider (no stored-voice or cloning contract); they remain Google-only capabilities.'
              : 'Keyless loopback speech endpoint (local server). Stored designed voices and sample cloning are refused typed on this provider (no stored-voice or cloning contract); they remain Google-only capabilities.',
          });
        } else {
          const geminiRoute = probes.env.GEMINI_PROVIDER?.trim().toLowerCase();
          const ttsKeyless = geminiRoute === 'api_key' && !probes.env.GEMINI_API_KEY?.trim();
          add(ttsKeyless
            ? { id: 'speech-tts', section: 'live', level: 'warn', label: 'Voice synthesis unavailable: GEMINI_PROVIDER=api_key without GEMINI_API_KEY', detail: 'Voice replies are disabled until Google TTS credentials are configured (or select TTS_PROVIDER=openai-compatible); the LLM provider selection does not provide text-to-speech.' }
            : { id: 'speech-tts', section: 'live', level: 'pass', label: `Voice synthesis available (Google TTS credential route configured, streaming synthesis ${ttsSelection.streaming ? 'on' : 'off'}, stored designed voices supported with consent attestation and provider-side deletion lifecycle, voice cloning from samples supported behind the clone consent gate with provider-verified consent audio)` });
        }
      } catch (err) {
        add({ id: 'speech-tts', section: 'live', level: 'fail', label: 'TTS provider configuration is invalid', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
      // #258 slice 14: encrypted voice-sample retention needs its own
      // key. A configured key passes (presence only); a malformed key
      // warns because retention will refuse; no key passes with the
      // honest state that cloning works without retention.
      const sampleKeyRaw = probes.env.WA_VOICE_SAMPLE_KEY?.trim();
      const sampleKeyValid = resolveVoiceSampleStoreKey(probes.env) !== undefined;
      add(sampleKeyValid
        ? { id: 'voice-sample-store', section: 'live', level: 'pass', label: 'Encrypted voice-sample retention available (AES-256-GCM store key configured)', detail: 'Retained cloning samples are encrypted at rest under a bounded expiry and can re-create their voice; revoking consent, deleting the voice, or erasing samples destroys them.' }
        : sampleKeyRaw
          ? { id: 'voice-sample-store', section: 'live', level: 'warn', label: 'WA_VOICE_SAMPLE_KEY is set but is not a base64 or hex 32-byte key', detail: 'Voice-sample retention refuses until the key is fixed; cloning without retention still works.' }
          : { id: 'voice-sample-store', section: 'live', level: 'pass', label: 'Voice-sample retention unavailable (no WA_VOICE_SAMPLE_KEY)', detail: 'Cloning works without retention: samples are discarded after creation. Set WA_VOICE_SAMPLE_KEY to a base64 or hex 32-byte key to enable encrypted retention and re-cloning.' });
      // #258 slice 4: the draft slot is derived from the selected provider's
      // draftGeneration capability; an unavailable slot warns with its reason.
      // Slice 6: an explicitly configured Vertex REST mount is reported with
      // its mount health, and its token exchange is probed live when a probe
      // transport is supplied — a failed exchange warns with the typed code,
      // never with upstream prose or credential material.
      let draftCheck: { available: boolean; label: string; detail?: string };
      try {
        const draftSlot = createHostDraftProvider({ provider: createLlmProvider(probes.env), env: probes.env, fetch: probes.vertexDraftFetch });
        if (!draftSlot.available) {
          draftCheck = { available: false, label: 'Objective drafting unavailable', detail: draftSlot.unavailableReason };
        } else if (draftSlot.mount?.implementation === 'vertex-rest') {
          const mount = draftSlot.mount;
          const base = `Objective drafting available via Vertex REST (project ${mount.projectId ?? 'pinned'}, ${mount.location ?? 'global'}, model ${draftSlot.modelId ?? 'pinned'}, token source ${mount.tokenSource ?? 'host'})`;
          if (probes.vertexDraftFetch) {
            const probe = await probeVertexDraftToken(probes.env, { fetch: probes.vertexDraftFetch });
            draftCheck = probe.status === 'verified'
              ? { available: true, label: `${base}; token exchange verified` }
              : { available: false, label: 'Objective drafting unavailable: Vertex token exchange failed', detail: `${base}; exchange refused (${printable(probe.status === 'refused' ? probe.code : probe.status)}) — check the service-account credential or metadata route, then re-run doctor.` };
          } else {
            draftCheck = { available: true, label: base, detail: 'Vertex mount configuration is valid; token exchange was not probed live.' };
          }
        } else {
          draftCheck = { available: true, label: `Objective drafting available (${draftSlot.id}, model ${draftSlot.modelId ?? 'pinned'})` };
        }
      } catch (err) {
        draftCheck = { available: false, label: 'Objective drafting unavailable', detail: printable(err instanceof Error ? err.message : String(err)) };
      }
      add(draftCheck.available
        ? { id: 'draft-generation', section: 'live', level: 'pass', label: draftCheck.label }
        : { id: 'draft-generation', section: 'live', level: 'warn', label: draftCheck.label, detail: draftCheck.detail });
      // #258 slice 12: roster partitions are reported per owner. Doctor
      // reads storage only, so it reports enrolled members per owner and
      // never claims live consent (verified at draft time).
      if (probes.consentedRosterOwners) {
        try {
          const owners = probes.consentedRosterOwners();
          if (owners === undefined) {
            add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'Consented-roster partitions unavailable', detail: 'The Team Coordinator host store could not be read; draft assignees stay unresolved until it is available.' });
          } else if (owners.length === 0) {
            add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'No consented-roster owner partitions', detail: 'No project owner authority exists yet; provision the Team Coordinator host to enable consented draft assignees.' });
          } else {
            const perOwner = owners.map(owner => `${owner.ownerId.slice(0, 8)}…: ${owner.projects} project(s), ${owner.enrolledMembers} enrolled member(s), ${owner.auditRows} consent-check audit row(s)`).join('; ');
            add({ id: 'consented-roster', section: 'live', level: 'pass', label: `Consented rosters partitioned across ${owners.length} owner(s)`, detail: `${perOwner}. Live consent is verified at draft time inside each owner's partition.` });
          }
        } catch (err) {
          add({ id: 'consented-roster', section: 'live', level: 'warn', label: 'Consented-roster partitions unavailable', detail: printable(err instanceof Error ? err.message : String(err)) });
        }
      }
    }
    if (!openaiCompatible && !claude) {
    // WA-AUDIT-01: an explicit GEMINI_PROVIDER is validated with the runtime's own resolver.
    let providerError = '';
    if (probes.env.GEMINI_PROVIDER?.trim()) {
      try { resolveGeminiProviderConfig(probes.env); } catch (err) {
        providerError = printable(err instanceof Error ? err.message : String(err));
      }
    }
    const provider = probes.env.GEMINI_PROVIDER?.trim().toLowerCase();
    const hasKey = provider !== 'vertex' && Boolean(probes.env.GEMINI_API_KEY);
    let gcloudOk = false;
    let gcloudError = '';
    if (!providerError && (provider === 'auto' || !hasKey)) {
      try { gcloudOk = await probes.gcloudAuthenticated(); } catch (err) {
        gcloudError = printable(err instanceof Error ? err.message : String(err));
      }
    }
    if (providerError) {
      add({ id: 'model-auth', section: 'live', level: 'fail', label: 'Model provider configuration is invalid', detail: providerError });
    } else if (gcloudOk) {
      add({ id: 'model-auth', section: 'live', level: 'pass', label: 'gcloud account and project available' });
    } else if (hasKey && probes.verifyModelKey) {
      // WA-011: key presence is not validity; verify against the model API.
      let keyValid = false;
      let keyError = '';
      try {
        keyValid = await probes.verifyModelKey();
      } catch (err) {
        keyError = printable(err instanceof Error ? err.message : String(err));
      }
      add(keyValid
        ? { id: 'model-auth', section: 'live', level: 'pass', label: 'Gemini API key verified with the model API' }
        : { id: 'model-auth', section: 'live', level: 'fail', label: 'GEMINI_API_KEY was rejected by the model API', detail: `The configured key did not authenticate.${keyError ? ` Verification error: ${keyError}` : ''}` });
    } else {
      add(hasKey
        ? { id: 'model-auth', section: 'live', level: 'pass', label: 'Gemini API key configured' }
        : { id: 'model-auth', section: 'live', level: 'fail', label: 'No model credentials', detail: `Set GEMINI_API_KEY, or run \`gcloud auth login\` and \`gcloud config set project <id>\` (the app uses the active gcloud account and project).${gcloudError ? ` gcloud said: ${gcloudError}` : ''}` });
    }
    }

    const transport = probes.env.WHATSAPP_TRANSPORT ?? 'baileys';
    if (transport === 'meta-cloud') {
      const missing = META_VARS.filter((name) => !probes.env[name]);
      add(missing.length === 0
        ? { id: 'transport', section: 'live', level: 'pass', label: 'Meta Cloud API variables are all set (not verified against Meta)' }
        : { id: 'transport', section: 'live', level: 'fail', label: 'Meta Cloud API is partially configured', detail: `Missing: ${missing.join(', ')}` });
      // #413: variable presence is not health — verify quality rating and messaging tier against Meta.
      if (missing.length === 0 && probes.metaPhoneHealth) {
        try {
          const health = await probes.metaPhoneHealth();
          const tier = formatMessagingLimit(health.messagingLimit);
          // #413: a failed tier lookup is a named warning, never a silent pass.
          const tierNote = health.messagingLimitState === 'unavailable'
            ? ` The messaging tier lookup failed${health.messagingLimitUnavailable ? `: ${health.messagingLimitUnavailable.summary}${health.messagingLimitUnavailable.fbtraceId ? ` Trace id ${health.messagingLimitUnavailable.fbtraceId}.` : ''}` : ''} ${health.messagingLimitUnavailable ? metaNextActionText(health.messagingLimitUnavailable.nextAction) : ''}`.trim()
            : '';
          if (health.qualityRating === 'RED') {
            add({ id: 'meta-phone-health', section: 'live', level: 'fail', label: `Meta phone quality RED, messaging tier ${tier}`, detail: `Meta restricts sending at RED quality. Review Account quality in Meta Business Manager and reduce negative feedback before sending more.${tierNote ? ` ${tierNote}` : ''}` });
          } else if (health.qualityRating === 'YELLOW') {
            add({ id: 'meta-phone-health', section: 'live', level: 'warn', label: `Meta phone quality YELLOW, messaging tier ${tier}`, detail: `Quality is slipping: Meta may tighten the messaging tier. Watch blocks and spam reports.${tierNote ? ` ${tierNote}` : ''}` });
          } else if (health.qualityRating === 'GREEN') {
            add(health.messagingLimitState === 'unavailable'
              ? { id: 'meta-phone-health', section: 'live', level: 'warn', label: `Meta phone quality GREEN, messaging tier unavailable`, detail: tierNote }
              : { id: 'meta-phone-health', section: 'live', level: 'pass', label: `Meta phone quality GREEN, messaging tier ${tier}` });
          } else {
            add({ id: 'meta-phone-health', section: 'live', level: 'warn', label: `Meta phone quality not reported, messaging tier ${tier}`, detail: `Meta returned no quality rating for this number yet.${tierNote ? ` ${tierNote}` : ''}` });
          }
        } catch (err) {
          const explanation = err instanceof MetaCloudTransportError ? err.metaError : undefined;
          add({
            id: 'meta-phone-health', section: 'live', level: 'fail',
            label: 'Meta phone health check failed',
            detail: explanation
              ? `${explanation.summary} ${metaNextActionText(explanation.nextAction)}${explanation.details ? ` Meta detail: ${explanation.details}` : ''}${explanation.fbtraceId ? ` Trace id ${explanation.fbtraceId}.` : ''}`
              : printable(err instanceof Error ? err.message : String(err))
          });
        }
      }
      // #417: template lifecycle health — broadcasts gate on the synced
      // status, so a stale or never-run sync is operator-actionable.
      if (probes.metaTemplateHealth) {
        let health: ReturnType<NonNullable<DoctorProbes['metaTemplateHealth']>>;
        try {
          health = probes.metaTemplateHealth();
        } catch {
          health = undefined;
        }
        if (!health || !health.lastSyncAt) {
          add({ id: 'meta-templates', section: 'live', level: 'warn', label: 'Meta templates have never been synced', detail: 'Template broadcasts cannot be gated on Meta approval status. Run `bun run cli templates sync`.' });
        } else if (health.nonSendable.length) {
          const names = health.nonSendable.slice(0, 5).map((t) => `${t.name} (${t.language}, ${t.status})`).join(', ');
          add({ id: 'meta-templates', section: 'live', level: 'warn', label: `${health.nonSendable.length} synced Meta template(s) are not sendable`, detail: `${names}${health.nonSendable.length > 5 ? ', …' : ''}. Broadcasts using them are blocked until Meta approves them; run \`bun run cli templates sync\` after fixing them in Meta Business Manager.` });
        } else if (Date.now() - health.lastSyncAt > 24 * 60 * 60 * 1000) {
          add({ id: 'meta-templates', section: 'live', level: 'warn', label: 'Meta template sync is stale (over 24h old)', detail: 'Run `bun run cli templates sync` to refresh approval statuses.' });
        } else {
          add({ id: 'meta-templates', section: 'live', level: 'pass', label: `${health.total} Meta template(s) synced, all sendable` });
        }
      }
    } else if (transport === 'baileys') {
      add(probes.sessionPaired()
        ? { id: 'transport', section: 'live', level: 'pass', label: 'Baileys session saved (connection not tested)' }
        : { id: 'transport', section: 'live', level: 'fail', label: 'No paired WhatsApp session', detail: 'Run `bun run cli pair`.' });
    } else {
      add({ id: 'transport', section: 'live', level: 'fail', label: `Unknown WHATSAPP_TRANSPORT "${printable(transport)}"`, detail: 'Use baileys or meta-cloud.' });
    }

    // #201 slice 1: the session file says paired; only the running agent knows
    // whether the channel is live. Not running is a warning: doctor often runs
    // before the first start.
    if (probes.ownerProbe) {
      const owner = await probes.ownerProbe();
      if (!owner.reachable) {
        add({ id: 'agent-process', section: 'live', level: 'warn', label: `Agent is not running at ${owner.address}`, detail: 'Live WhatsApp connection state was not checked. Start the agent with `bun run dev` (or your service manager) and run doctor again.' });
      } else if (owner.ready) {
        add({ id: 'agent-process', section: 'live', level: 'pass', label: `Agent is running at ${owner.address}; ${owner.transportMode} channel ready (${printable(owner.transportState)})` });
      } else {
        add({ id: 'agent-process', section: 'live', level: 'warn', label: `Agent is running at ${owner.address}, but its ${owner.transportMode} channel is not ready (${printable(owner.transportState)})`, detail: 'Open the dashboard health view, or read the failures in /readyz, for the cause and the runbook.' });
      }
    }

    // #494: proxy reachability is a live fact, proven by tunnelling to
    // the WhatsApp endpoint — config validity alone (preflight) does not
    // mean egress works. In meta-cloud mode the proxy is unused by
    // design (Baileys socket egress only), which is a warning, not a pass.
    if (egressProxy.kind === 'configured') {
      const endpoint = describeEgressProxy(egressProxy.config);
      if (transport === 'meta-cloud') {
        add({ id: 'egress-proxy', section: 'live', level: 'warn', label: `Egress proxy ${endpoint} is unused in meta-cloud mode`, detail: 'WA_EGRESS_PROXY_URL scopes Baileys socket egress only; Meta Cloud traffic goes directly to graph.facebook.com. Unset it or switch WHATSAPP_TRANSPORT to baileys.' });
      } else if (transport === 'baileys') {
        if (probes.egressProxyProbe) {
          try {
            const probe = await probes.egressProxyProbe(egressProxy.config);
            add(probe.ok
              ? { id: 'egress-proxy', section: 'live', level: 'pass', label: `Egress proxy ${endpoint} tunnels to WhatsApp (${probe.latencyMs}ms)` }
              : { id: 'egress-proxy', section: 'live', level: 'fail', label: `Egress proxy ${endpoint} cannot tunnel to WhatsApp`, detail: `${printable(probe.error)}. The socket fails closed while a proxy is configured; fix the proxy or unset WA_EGRESS_PROXY_URL to restore direct egress.` });
          } catch (err) {
            add({ id: 'egress-proxy', section: 'live', level: 'fail', label: `Egress proxy ${endpoint} probe failed`, detail: printable(err instanceof Error ? err.message : String(err)) });
          }
        } else {
          add({ id: 'egress-proxy', section: 'live', level: 'warn', label: `Egress proxy ${endpoint} configured (reachability not probed)` });
        }
      }
    }

    // #504: the Chatwoot bridge is operator-run infrastructure; a paused
    // bridge, dead mirror deliveries, or unmapped assignees are
    // operator-actionable, while a disabled bridge is a clean pass.
    if (probes.chatwootHealth) {
      try {
        const health = probes.chatwootHealth();
        if (!health || !health.enabled) {
          add({ id: 'chatwoot-bridge', section: 'live', level: 'pass', label: 'Chatwoot bridge disabled' });
        } else if (!health.configured) {
          add({ id: 'chatwoot-bridge', section: 'live', level: 'warn', label: 'Chatwoot bridge enabled but not fully configured', detail: 'Set the base URL, account, and inbox in the dashboard Chatwoot panel and CHATWOOT_API_TOKEN in the environment.' });
        } else if (health.pausedReason) {
          add({ id: 'chatwoot-bridge', section: 'live', level: 'warn', label: `Chatwoot bridge paused (${printable(health.pausedReason)})`, detail: 'Fix the cause (usually the API token), then run the connection test in the dashboard Chatwoot panel to resume mirroring.' });
        } else if (health.dead > 0 || health.unmappedAssignments > 0 || health.overdueSnoozes > 0) {
          const parts: string[] = [];
          if (health.dead > 0) parts.push(`${health.dead} dead mirror deliver${health.dead === 1 ? 'y' : 'ies'}`);
          if (health.unmappedAssignments > 0) parts.push(`${health.unmappedAssignments} unmapped assignment(s)`);
          if (health.overdueSnoozes > 0) parts.push(`${health.overdueSnoozes} snoozed conversation(s) past expiry`);
          add({ id: 'chatwoot-bridge', section: 'live', level: 'warn', label: `Chatwoot bridge needs attention: ${parts.join(', ')}`, detail: 'Open the dashboard Chatwoot panel: redrive dead deliveries, map local assignees to Chatwoot agent IDs for assignment sync, and run a drain to reopen expired snoozes.' });
        } else {
          add({ id: 'chatwoot-bridge', section: 'live', level: 'pass', label: `Chatwoot bridge healthy (${health.pending} mirror deliver${health.pending === 1 ? 'y' : 'ies'} pending)` });
        }
      } catch (err) {
        add({ id: 'chatwoot-bridge', section: 'live', level: 'warn', label: 'Chatwoot bridge health could not be read', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    // #451: a saved session can still be silent-dead. The durable watchdog
    // facts say whether the channel last flowed or is stuck mute; an active
    // alert means bounded auto-repair already exhausted and a human is due.
    if (probes.transportHealth) {
      try {
        const health = probes.transportHealth();
        if (health) {
          const minutes = Math.round(health.episodeAgeMs / 60_000);
          if (health.alertActive) {
            add({ id: 'transport-mute', section: 'live', level: 'fail', label: `Transport watchdog alert active: channel silent for ${minutes}m after ${health.recycleAttemptsInWindow} recycle attempt(s)`, detail: 'Check the phone connection and Meta webhook configuration, then restart the app. The alert clears automatically when inbound traffic or receipts resume.' });
          } else if (health.mute) {
            add({ id: 'transport-mute', section: 'live', level: 'warn', label: `Channel looks mute: no confirmed message flow for ${minutes}m`, detail: 'The watchdog recycles a mute Baileys socket automatically (bounded). If the app is running, watch /readyz; if it is stopped, this is the last recorded state.' });
          } else {
            add({ id: 'transport-mute', section: 'live', level: 'pass', label: `No mute episode recorded (last state ${printable(health.state)})` });
          }
        }
      } catch (err) {
        add({ id: 'transport-mute', section: 'live', level: 'warn', label: 'Transport health could not be read', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    // #453: a tripped webhook circuit-breaker or dead-letter backlog is
    // operator-actionable but never an app outage — warn, don't fail.
    if (probes.webhookAlerts) {
      try {
        const alerts = probes.webhookAlerts();
        if (alerts) {
          if (alerts.active > 0) {
            const minutes = Math.round((alerts.oldestActiveAgeMs ?? 0) / 60_000);
            add({ id: 'crm-webhook-alerts', section: 'live', level: 'warn', label: `${alerts.active} CRM webhook alert(s) need attention (oldest ${minutes}m)`, detail: 'A webhook endpoint is paused by its circuit-breaker or holds dead-letter deliveries. Open the CRM webhooks panel, fix the endpoint, then resume or redrive; alerts resolve automatically on recovery.' });
          } else if (alerts.acknowledged > 0) {
            add({ id: 'crm-webhook-alerts', section: 'live', level: 'pass', label: `${alerts.acknowledged} CRM webhook alert(s) acknowledged, none awaiting attention` });
          } else {
            add({ id: 'crm-webhook-alerts', section: 'live', level: 'pass', label: 'No active CRM webhook alerts' });
          }
        }
      } catch (err) {
        add({ id: 'crm-webhook-alerts', section: 'live', level: 'warn', label: 'CRM webhook alerts could not be read', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    // #297: the calibration tally — how much owner-labeled outcome data the
    // autopilot gate has accumulated, and whether any intent can calibrate yet.
    if (probes.draftOutcomes) {
      try {
        const outcomes = probes.draftOutcomes();
        if (outcomes) {
          const acceptance = outcomes.acceptanceRate === null ? 'no decided drafts yet' : `${Math.round(outcomes.acceptanceRate * 100)}% accepted as-is`;
          const readiness = outcomes.calibrationReadyIntents > 0
            ? `${outcomes.calibrationReadyIntents} intent(s) reached the 50-outcome calibration sample.`
            : 'No intent has reached the 50-outcome calibration sample yet.';
          // #297 slice 1c: the shadow calibrator's would-be thresholds are
          // evidence for the brief picks; the line names them as shadow-only.
          const shadowTarget = outcomes.shadowTargetErrorRate === undefined ? '' : `${Math.round(outcomes.shadowTargetErrorRate * 100)}%`;
          const shadow = outcomes.shadowCandidateIntents === undefined
            ? ''
            : outcomes.shadowCandidateIntents > 0
              ? ` Shadow calibration: ${outcomes.shadowCandidateIntents} intent(s) have a candidate threshold at the ${shadowTarget} error target${typeof outcomes.shadowGlobalCandidate === 'number' ? ` (global candidate ${outcomes.shadowGlobalCandidate.toFixed(2)})` : ''} — shadow only, gate unchanged. See GET /api/drafts/calibration/shadow.`
              : ` Shadow calibration: no intent has a candidate threshold at the ${shadowTarget} error target yet — shadow only, gate unchanged. See GET /api/drafts/calibration/shadow.`;
          add({
            id: 'draft-outcomes', section: 'live', level: 'pass',
            label: `Draft outcomes: ${outcomes.decisions} decision(s), ${outcomes.decided} decided, ${outcomes.pending} pending (${acceptance})`,
            detail: `${readiness} See GET /api/drafts/calibration.${shadow}`
          });
        }
      } catch (err) {
        add({ id: 'draft-outcomes', section: 'live', level: 'warn', label: 'Draft outcomes could not be read', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    const token = probes.env.AGENT_DASHBOARD_TOKEN ?? '';
    const host = probes.env.HOST || '127.0.0.1'; // same fallback as server startup
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase());
    if (!loopback && token.length < 24) {
      add({ id: 'dashboard-auth', section: 'live', level: 'fail', label: 'Non-loopback HOST without a strong AGENT_DASHBOARD_TOKEN', detail: 'Use a random token of at least 24 characters, for example `openssl rand -hex 32`.' });
    }

    // #442: host pinning admits loopback and configured hosts only. Surface
    // configurations that would reject legitimate traffic or weaken the pin.
    try {
      const pinning = resolveHostPinningConfig(probes.env);
      if (pinning.trustedProxy && token.length < 24) {
        add({ id: 'host-pinning', section: 'live', level: 'fail', label: 'AGENT_TRUSTED_PROXY=true without a strong AGENT_DASHBOARD_TOKEN', detail: 'A trusted proxy exposes the API beyond loopback; startup refuses this combination. Set a random token of at least 24 characters.' });
      } else if (pinning.trustedProxy && pinning.rules.length === 0) {
        add({ id: 'host-pinning', section: 'live', level: 'warn', label: 'Trusted-proxy mode with no pinned public host', detail: 'Forwarded hosts other than loopback will be rejected. Set AGENT_ALLOWED_HOSTS or AGENT_ALLOWED_ORIGINS to the public host.' });
      } else if (!loopback && pinning.rules.length === 0) {
        add({ id: 'host-pinning', section: 'live', level: 'warn', label: 'Non-loopback HOST with no pinned public host', detail: 'Requests by public hostname will be rejected by host pinning (IP-literal access still works with a token). Set AGENT_ALLOWED_HOSTS or AGENT_ALLOWED_ORIGINS to the public host.' });
      } else {
        add({ id: 'host-pinning', section: 'live', level: 'pass', label: pinning.trustedProxy ? 'Host pinning on, trusted-proxy mode' : 'Host pinning on' });
      }
    } catch (err) {
      add({ id: 'host-pinning', section: 'live', level: 'fail', label: 'Invalid host-pinning configuration', detail: printable(err instanceof Error ? err.message : String(err)) });
    }

    if (probes.checkExternalMcp) {
      try {
        const servers = await probes.checkExternalMcp();
        for (const srv of servers) {
          if (srv.status === 'disabled') continue;
          if (srv.status === 'connected') {
            add({ id: `mcp-${srv.name}`, section: 'live', level: 'pass', label: `External MCP '${srv.name}' connected (${srv.toolCount} tools)` });
          } else {
            add({ id: `mcp-${srv.name}`, section: 'live', level: 'warn', label: `External MCP '${srv.name}' unavailable (${srv.status})`, detail: srv.lastError });
          }
        }
      } catch (err) {
        add({ id: 'mcp-external', section: 'live', level: 'warn', label: 'External MCP check failed', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    if (probes.checkCalendarBindings) {
      try {
        for (const binding of await probes.checkCalendarBindings()) {
          const id = `calendar-${binding.providerId}`;
          if (binding.state === 'ok') {
            add({ id, section: 'live', level: 'pass', label: `Calendar binding '${binding.providerId}' (${binding.kind}, ${binding.mode}) healthy` });
          } else if (binding.state === 'revoked') {
            add({ id, section: 'live', level: 'fail', label: `Calendar binding '${binding.providerId}' OAuth grant revoked — bookings fail closed`, detail: printable(binding.detail) });
          } else {
            add({ id, section: 'live', level: 'warn', label: `Calendar binding '${binding.providerId}' credential ${binding.state} — bookings fail closed until fixed`, detail: printable(binding.detail) });
          }
        }
      } catch (err) {
        add({ id: 'calendar-bindings', section: 'live', level: 'warn', label: 'Calendar binding check failed', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    if (probes.checkReminderChannels) {
      try {
        const reminders = await probes.checkReminderChannels();
        if (reminders && reminders.servicesEnabled > 0) {
          if (reminders.emailConfigured || reminders.smsConfigured || reminders.whatsappConfigured) {
            add({ id: 'reminder-channels', section: 'live', level: 'pass', label: `Reminder channels ready (WhatsApp ${reminders.whatsappConfigured ? 'on' : 'off'}, email ${reminders.emailConfigured ? 'configured' : 'off'}, SMS ${reminders.smsConfigured ? 'configured' : 'off'}, opt-out ingestion SMS ${reminders.smsInboundConfigured ? 'on' : 'off'} / email ${reminders.emailUnsubscribeConfigured ? 'on' : 'off'}, out-of-window template ${reminders.whatsappTemplateSendable ? 'approved' : reminders.whatsappTemplateConfigured ? 'configured but not approved' : 'not configured'}, ${reminders.servicesEnabled} service(s) enabled)` });
            if (reminders.whatsappTemplateConfigured && !reminders.whatsappTemplateSendable) {
              add({ id: 'reminder-template', section: 'live', level: 'warn', label: 'WhatsApp reminder template is configured but not currently approved — out-of-window reminders will hold', detail: 'Sync Meta templates and confirm the reminder template is approved' });
            }
          } else {
            add({ id: 'reminder-channels', section: 'live', level: 'warn', label: 'Reminder channels enabled on a service but no transport resolves — deliveries will record unconfigured', detail: 'Set the env vars named in the reminder transport config' });
          }
        }
      } catch (err) {
        add({ id: 'reminder-channels', section: 'live', level: 'warn', label: 'Reminder channel check failed', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }

    if (probes.checkBookingPayments) {
      try {
        const payments = await probes.checkBookingPayments();
        if (payments && (payments.configured || payments.servicesWithTerms > 0)) {
          if (payments.checkoutResolvable && payments.webhookConfigured) {
            add({ id: 'booking-payments', section: 'live', level: 'pass', label: `Booking payments ready (hosted checkout + signed webhook resolve, ${payments.servicesWithTerms} priced service(s)${payments.refundsPending > 0 ? `, ${payments.refundsPending} refund(s) pending owner completion` : ''})` });
          } else {
            add({ id: 'booking-payments', section: 'live', level: 'warn', label: 'Booking payments priced or configured but the slot does not resolve — priced holds will wait payment_pending with no checkout link', detail: 'Set the env vars named in the payment slot config (checkout endpoint, API secret, webhook secret)' });
          }
          if (payments.refundsPending > 0) {
            add({ id: 'booking-refunds', section: 'live', level: 'warn', label: `${payments.refundsPending} booking refund(s) pending — complete the refund at the provider, then mark it done`, detail: 'Refunds are honest-manual: the slot records refund_pending (or partially_refunded with the remainder due) until the owner completes it' });
          }
          if ((payments.balancesOverdue ?? 0) > 0) {
            add({ id: 'booking-balances', section: 'live', level: 'warn', label: `${payments.balancesOverdue} deposit balance(s) overdue — bookings stay confirmed; collect the balance or cancel manually`, detail: 'An overdue balance never auto-cancels a paid booking; the balance link rides the appointment reminders' });
          }
        }
      } catch (err) {
        add({ id: 'booking-payments', section: 'live', level: 'warn', label: 'Booking payment check failed', detail: printable(err instanceof Error ? err.message : String(err)) });
      }
    }
  }

  const failures = checks.filter((c) => c.level === 'fail').length;
  const warnings = checks.filter((c) => c.level === 'warn').length;
  const preflightOk = !checks.some((c) => c.section === 'preflight' && c.level === 'fail');
  const exitCode = failures > 0 || (options.strict === true && warnings > 0) ? 1 : 0;
  const liveReady = !options.preflightOnly && exitCode === 0;
  return { checks, failures, warnings, preflightOk, liveReady, exitCode };
}

export function formatDoctorReport(report: DoctorReport, options: { preflightOnly?: boolean } = {}): string {
  const icon = { pass: '✓', warn: '⚠', fail: '✗' } as const;
  const lines: string[] = [];
  for (const section of ['preflight', 'live'] as const) {
    const rows = report.checks.filter((c) => c.section === section);
    if (rows.length === 0) continue;
    lines.push(section === 'preflight' ? 'Install preflight' : 'Live readiness');
    for (const c of rows) {
      lines.push(`  ${icon[c.level]} ${c.label}`);
      if (c.detail) lines.push(`    ${c.detail}`);
    }
  }
  lines.push('');
  if (report.failures > 0) {
    lines.push(`NOT READY: ${report.failures} check(s) failed${report.warnings ? `, ${report.warnings} warning(s)` : ''}.`);
  } else if (report.exitCode !== 0) {
    lines.push(`NOT READY (--strict): ${report.warnings} warning(s) treated as failures.`);
  } else if (options.preflightOnly) {
    lines.push('Preflight passed. Live readiness was not checked (run `doctor` without --preflight).');
  } else {
    lines.push(`Ready to start${report.warnings ? ` (${report.warnings} warning(s))` : ''}. Credentials and connection are configured, not proven live: start the app and watch the status.`);
  }
  return lines.join('\n');
}
