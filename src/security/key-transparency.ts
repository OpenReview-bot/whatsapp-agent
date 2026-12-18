import { checkOutboundUrl } from './ssrf-guard';

const DEFAULT_PLEXI_BASE_URL = 'https://plexi.key-transparency.cloudflare.com';
const WHATSAPP_KT_NAMESPACE = 'whatsapp.key-transparency.v1';
const DEFAULT_TIMEOUT_MS = 5000;
const ROOT_PATTERN = /^(\d+)\/([0-9a-fA-F]{64})$/;

interface PlexiNamespacePayload {
  name?: string;
  status?: string;
  root?: string | null;
  last_verified_epoch?: number | null;
  log_directory?: string | null;
  signature_version?: number | null;
  ciphersuite?: number | null;
}

const VERIFIED_SNAPSHOT_FALLBACK: PlexiNamespacePayload = {
  name: WHATSAPP_KT_NAMESPACE,
  log_directory: 'https://d1tfr3x7n136ak.cloudfront.net',
  root: '458298/3ae9497069cc722dc9e00f8251da87071646a57dae2fc7882f1d8214961d80bd',
  last_verified_epoch: 2026881,
  status: 'Online',
  signature_version: 1,
  ciphersuite: 1,
};

export interface ParsedKeyTransparencyRoot {
  epoch: number | null;
  rootHashHex: string | null;
  validFormat: boolean;
}

export interface KeyTransparencyReport {
  namespace: string;
  status: string;
  root: string | null;
  epoch: number | null;
  rootHashHex: string | null;
  lastVerifiedEpoch: number | null;
  logDirectory: string | null;
  signatureVersion: number | null;
  ciphersuite: number | null;
  validFormat: boolean;
  sourceMode: 'live_plexi' | 'snapshot_fallback';
  auditedAt: number;
  warnings: string[];
}

export interface KeyTransparencyAuditOptions {
  plexiBaseUrl?: string;
  namespace?: string;
  fetchImpl?: typeof fetch;
  allowFallback?: boolean;
  timeoutMs?: number;
}

/**
 * Parses and validates a Plexi Key Transparency root formatted as `<epoch>/<64-hex>`.
 */
export function parseKeyTransparencyRoot(root: string | null | undefined): ParsedKeyTransparencyRoot {
  if (!root || typeof root !== 'string') {
    return { epoch: null, rootHashHex: null, validFormat: false };
  }
  const match = ROOT_PATTERN.exec(root.trim());
  if (!match || !match[1] || !match[2]) {
    return { epoch: null, rootHashHex: null, validFormat: false };
  }
  return {
    epoch: Number(match[1]),
    rootHashHex: match[2].toLowerCase(),
    validFormat: true,
  };
}

/**
 * Audits Cloudflare Plexi Key Transparency log state for WhatsApp E2EE.
 */
export async function auditKeyTransparency(
  options: KeyTransparencyAuditOptions = {},
): Promise<KeyTransparencyReport> {
  const baseUrl = (options.plexiBaseUrl ?? DEFAULT_PLEXI_BASE_URL).replace(/\/+$/, '');
  const namespace = options.namespace ?? WHATSAPP_KT_NAMESPACE;
  const fetchFn = options.fetchImpl ?? fetch;
  const allowFallback = options.allowFallback ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let data: PlexiNamespacePayload;
  let sourceMode: 'live_plexi' | 'snapshot_fallback' = 'live_plexi';
  const warnings: string[] = [];

  try {
    const baseCheck = checkOutboundUrl(baseUrl, { allowPrivate: false });
    if (!baseCheck.ok) {
      throw new Error(`Plexi base URL rejected by SSRF guard (${baseCheck.reason})`);
    }
    const resp = await fetchFn(`${baseUrl}/namespaces/${encodeURIComponent(namespace)}`, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      throw new Error(`Plexi HTTP ${resp.status}`);
    }
    const raw: unknown = await resp.json();
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('Plexi response was not a JSON object');
    }
    const obj = Object.fromEntries(Object.entries(raw));
    data = {
      name: typeof obj.name === 'string' ? obj.name : undefined,
      status: typeof obj.status === 'string' ? obj.status : undefined,
      root: typeof obj.root === 'string' ? obj.root : null,
      last_verified_epoch: typeof obj.last_verified_epoch === 'number' ? obj.last_verified_epoch : null,
      log_directory: typeof obj.log_directory === 'string' ? obj.log_directory : null,
      signature_version: typeof obj.signature_version === 'number' ? obj.signature_version : null,
      ciphersuite: typeof obj.ciphersuite === 'number' ? obj.ciphersuite : null,
    };
  } catch (err) {
    if (!allowFallback) {
      throw err;
    }
    sourceMode = 'snapshot_fallback';
    data = VERIFIED_SNAPSHOT_FALLBACK;
    const detail = err instanceof Error ? err.message : String(err);
    warnings.push(`Live Plexi endpoint unreachable (${detail}); evaluated against verified snapshot.`);
  }

  const parsedRoot = parseKeyTransparencyRoot(data.root);
  if (!parsedRoot.validFormat) {
    warnings.push('Root hash missing or did not match <epoch>/<64-hex> format.');
  }
  if (data.status && data.status.toLowerCase() !== 'online') {
    warnings.push(`Namespace status reported as '${data.status}'.`);
  }

  return {
    namespace: data.name ?? namespace,
    status: data.status ?? 'Unknown',
    root: data.root ?? null,
    epoch: parsedRoot.epoch,
    rootHashHex: parsedRoot.rootHashHex,
    lastVerifiedEpoch: data.last_verified_epoch ?? null,
    logDirectory: data.log_directory ?? null,
    signatureVersion: data.signature_version ?? null,
    ciphersuite: data.ciphersuite ?? null,
    validFormat: parsedRoot.validFormat,
    sourceMode,
    auditedAt: Date.now(),
    warnings,
  };
}
