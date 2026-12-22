/**
 * #212: redacted diagnostic bundle an operator can attach to a support
 * request. It composes surfaces that already exist (doctor checks, the
 * diagnostics snapshot, durable delivery counts, version and profile) and
 * runs every value through one fail-closed redaction pass before anything
 * leaves the process. There is no upload path: callers write the bundle to a
 * file or return it to the authenticated owner.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrubCredentials } from '../domain/credential-scrubber';

export const DIAGNOSTIC_BUNDLE_VERSION = 1;
/** Upper bound on the serialized bundle; larger sections are dropped, never sent whole. */
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 512 * 1024;
const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 200;
const MAX_STRING_CHARS = 2_000;

/** Key names whose values are never exported, whatever their shape. */
const SECRET_KEY = /(token|secret|password|passwd|passphrase|authorization|cookie|api[-_]?key|credential|private[-_]?key|signature|session[-_]?key|ciphertext)/i;
/** Message targets and phone numbers: a support bundle must not identify customers. */
const JID = /\b[0-9A-Za-z._-]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|broadcast|newsletter)\b/g;
const PHONE = /(?<![\w.])\+?\d(?:[\s-]?\d){8,14}(?![\w.])/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/**
 * Environment names whose presence (never value) is reported: the variables
 * `.env.example` documents, or a core prefix list when that file is absent.
 */
const ENV_FALLBACK_PREFIXES = ['AGENT_', 'WA_', 'WHATSAPP_', 'META_CLOUD_', 'GEMINI_', 'LLM_', 'MEDIA_S3_', 'CHATWOOT_'];
const ENV_CORE_NAMES = ['DATA_DIR', 'NODE_ENV', 'PORT', 'TZ'];

function documentedEnvNames(): Set<string> | undefined {
  try {
    const text = readFileSync(join(import.meta.dir, '..', '..', '.env.example'), 'utf8');
    const names = new Set(ENV_CORE_NAMES);
    for (const match of text.matchAll(/^#?\s*([A-Z][A-Z0-9_]{0,63})=/gm)) {
      if (match[1]) names.add(match[1]);
    }
    return names;
  } catch {
    return undefined;
  }
}

export interface DiagnosticCheck {
  id: string;
  section: string;
  level: string;
  label: string;
  detail?: string;
}

export interface DiagnosticBundleSources {
  appVersion: string;
  bunVersion: string;
  platform: string;
  runtimeProfile?: string;
  transport?: string;
  generatedAt: number;
  env?: Record<string, string | undefined>;
  /** Names whose presence may be reported; defaults to the names `.env.example` documents. */
  documentedEnv?: Set<string>;
  doctor?: { checks: DiagnosticCheck[]; failures: number; warnings: number; preflightOk: boolean; liveReady: boolean };
  capabilities?: Array<{ capability: string; enabled: boolean; reason: string }>;
  /** Free-form operational counts (delivery ledger, archive, diagnostics snapshot). Redacted like everything else. */
  sections?: Record<string, unknown>;
}

export interface DiagnosticBundle {
  bundleVersion: number;
  generatedAt: string;
  app: { version: string; bun: string; platform: string; runtimeProfile?: string; transport?: string };
  configuredEnv: Record<string, boolean>;
  doctor?: DiagnosticBundleSources['doctor'];
  capabilities?: DiagnosticBundleSources['capabilities'];
  sections: Record<string, unknown>;
  redaction: { policy: string; droppedSections: string[] };
}

function redactString(value: string): string {
  const scrubbed = scrubCredentials(value)
    .replace(JID, '[REDACTED_ID]')
    .replace(EMAIL, '[REDACTED_EMAIL]')
    .replace(PHONE, '[REDACTED_NUMBER]');
  return scrubbed.length > MAX_STRING_CHARS ? `${scrubbed.slice(0, MAX_STRING_CHARS)}…` : scrubbed;
}

/**
 * Recursive, fail-closed redaction: secret-named keys lose their value,
 * strings are scrubbed, and anything that is not plain JSON data is dropped.
 */
export function redactDiagnosticValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return redactString(value);
  if (depth >= MAX_DEPTH) return '[TRUNCATED_DEPTH]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactDiagnosticValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) items.push(`[TRUNCATED ${value.length - MAX_ARRAY_ITEMS} items]`);
    return items;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return redactRecord(Object.fromEntries(Object.entries(value)), depth);
  }
  // Dates, maps, class instances, functions, symbols, bigints: not plain data.
  return undefined;
}

function redactRecord(record: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    out[redactString(key)] = SECRET_KEY.test(key) ? '[REDACTED]' : redactDiagnosticValue(child, depth + 1);
  }
  return out;
}

function redactDoctor(doctor: NonNullable<DiagnosticBundleSources['doctor']>): NonNullable<DiagnosticBundleSources['doctor']> {
  return {
    checks: doctor.checks.slice(0, MAX_ARRAY_ITEMS).map((check) => {
      const safe: DiagnosticCheck = {
        id: redactString(check.id),
        section: redactString(check.section),
        level: redactString(check.level),
        label: redactString(check.label),
      };
      if (check.detail) safe.detail = redactString(check.detail);
      return safe;
    }),
    failures: doctor.failures,
    warnings: doctor.warnings,
    preflightOk: doctor.preflightOk,
    liveReady: doctor.liveReady,
  };
}

function configuredEnv(env: Record<string, string | undefined> | undefined, documented: Set<string> | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!env) return out;
  for (const name of Object.keys(env).toSorted()) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) continue;
    const listed = documented
      ? documented.has(name)
      : ENV_CORE_NAMES.includes(name) || ENV_FALLBACK_PREFIXES.some((prefix) => name.startsWith(prefix));
    if (listed) out[name] = Boolean(env[name]?.trim());
  }
  return out;
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function buildDiagnosticBundle(sources: DiagnosticBundleSources): DiagnosticBundle {
  const sections = redactRecord(sources.sections ?? {});
  const bundle: DiagnosticBundle = {
    bundleVersion: DIAGNOSTIC_BUNDLE_VERSION,
    generatedAt: new Date(sources.generatedAt).toISOString(),
    app: {
      version: redactString(sources.appVersion),
      bun: redactString(sources.bunVersion),
      platform: redactString(sources.platform),
      ...(sources.runtimeProfile ? { runtimeProfile: redactString(sources.runtimeProfile) } : {}),
      ...(sources.transport ? { transport: redactString(sources.transport) } : {}),
    },
    configuredEnv: configuredEnv(sources.env, sources.documentedEnv ?? documentedEnvNames()),
    ...(sources.doctor ? { doctor: redactDoctor(sources.doctor) } : {}),
    ...(sources.capabilities ? {
      capabilities: sources.capabilities.map((row) => ({ capability: redactString(row.capability), enabled: row.enabled, reason: redactString(row.reason) })),
    } : {}),
    sections,
    redaction: {
      policy: 'secret-named keys removed; credentials, chat ids, phone numbers and emails scrubbed; no upload path',
      droppedSections: [],
    },
  };
  // Size bound: drop the largest free-form sections first, never truncate mid-value.
  const names = Object.keys(bundle.sections).toSorted((a, b) => byteLength(bundle.sections[b]) - byteLength(bundle.sections[a]));
  for (const name of names) {
    if (byteLength(bundle) <= MAX_DIAGNOSTIC_BUNDLE_BYTES) break;
    delete bundle.sections[name];
    bundle.redaction.droppedSections.push(name);
  }
  if (byteLength(bundle) > MAX_DIAGNOSTIC_BUNDLE_BYTES && bundle.doctor) {
    bundle.doctor = { ...bundle.doctor, checks: bundle.doctor.checks.map(({ id, section, level, label }) => ({ id, section, level, label })) };
    bundle.redaction.droppedSections.push('doctor.details');
  }
  return bundle;
}

export function diagnosticBundleFileName(generatedAt: number): string {
  return `whatsapp-agent-diagnostics-${new Date(generatedAt).toISOString().replaceAll(/[:.]/g, '-')}.json`;
}

/** The installed app version from package.json; 'unknown' when it cannot be read. */
export function readAppVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'package.json'), 'utf8'));
    return typeof parsed === 'object' && parsed !== null && 'version' in parsed && typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
