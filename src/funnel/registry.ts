import { validateHeaderName, validateHeaderValue } from 'node:http';
import { checkOutboundUrl } from '../security/ssrf-guard';
import type { FunnelMethodConfig, FunnelTarget } from './types';

export interface FunnelRegistryOptions {
  apiKeys?: string[];
  initialMethods?: FunnelMethodConfig[];
}

/** Registration caps (#446): a method is an operator fan-out list, not a payload channel. */
export const FUNNEL_MAX_TARGETS_PER_METHOD = 64;
export const FUNNEL_MAX_HEADERS_PER_TARGET = 32;
export const FUNNEL_MAX_METHOD_NAME_LENGTH = 128;

const VALID_MODES = new Set(['ALL_SETTLED', 'FIRST_SUCCESS', 'QUORUM']);
const VALID_TARGET_METHODS = new Set(['GET', 'POST', 'PUT']);

/**
 * Constant-time key equality (#446): XOR-accumulates over a fixed
 * minimum window so the comparison time reveals neither the match
 * position nor (for keys up to the window) the configured length.
 * Hash-free by design — nothing derived from a key is ever stored.
 */
const KEY_COMPARE_MIN_WINDOW = 256;
function constantTimeKeyEqual(candidate: string, configured: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(configured, 'utf8');
  const window = Math.max(a.length, b.length, KEY_COMPARE_MIN_WINDOW);
  let diff = a.length ^ b.length;
  for (let i = 0; i < window; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTarget(raw: unknown): FunnelTarget {
  if (!isRecord(raw)) throw new Error('Funnel target must be an object');
  if (typeof raw.id !== 'string') throw new Error('Funnel target id is required');
  if (typeof raw.url !== 'string') throw new Error(`Funnel target '${raw.id}' requires a URL`);
  const target: FunnelTarget = {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    url: raw.url,
    enabled: raw.enabled !== false,
  };
  if (raw.method === 'GET' || raw.method === 'POST' || raw.method === 'PUT') target.method = raw.method;
  else if (raw.method !== undefined) throw new Error(`Funnel target '${raw.id}' has an unsupported method`);
  if (raw.headers !== undefined) {
    if (!isRecord(raw.headers)) throw new Error(`Funnel target '${raw.id}' headers must be an object`);
    const headers: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(raw.headers)) {
      if (typeof value !== 'string') throw new Error(`Funnel target '${raw.id}' header '${name}' must be a string`);
      headers[name] = value;
    }
    target.headers = headers;
  }
  if (typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)) target.timeoutMs = raw.timeoutMs;
  if (typeof raw.weight === 'number' && Number.isFinite(raw.weight)) target.weight = raw.weight;
  if (typeof raw.retries === 'number' && Number.isFinite(raw.retries)) target.retries = raw.retries;
  if (raw.authHeader !== undefined) {
    if (typeof raw.authHeader !== 'string') throw new Error(`Funnel target '${raw.id}' authHeader must be a string`);
    target.authHeader = raw.authHeader;
  }
  if (raw.allowInternal !== undefined) {
    if (typeof raw.allowInternal !== 'boolean') throw new Error(`Funnel target '${raw.id}' allowInternal must be a boolean`);
    target.allowInternal = raw.allowInternal;
  }
  return target;
}

/**
 * Parse an untrusted method registration body into a typed config
 * (#446). Unknown fields are dropped rather than carried into the
 * registry, so a registration cannot smuggle extra state past the
 * typed surface. URL/cap validation happens in registerMethod.
 */
export function parseFunnelMethodConfig(raw: unknown): FunnelMethodConfig {
  if (!isRecord(raw)) throw new Error('Invalid method configuration');
  if (typeof raw.method !== 'string' || !raw.method.trim()) throw new Error('Method name is required');
  if (raw.mode !== 'ALL_SETTLED' && raw.mode !== 'FIRST_SUCCESS' && raw.mode !== 'QUORUM') {
    throw new Error('Unsupported funnel execution mode');
  }
  if (raw.targets !== undefined && !Array.isArray(raw.targets)) throw new Error('Funnel targets must be an array');
  const config: FunnelMethodConfig = {
    method: raw.method,
    description: typeof raw.description === 'string' ? raw.description : '',
    mode: raw.mode,
    targets: (raw.targets ?? []).map(parseTarget),
    timeoutMs: typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) ? raw.timeoutMs : 5000,
  };
  if (typeof raw.circuitBreakerThreshold === 'number' && Number.isFinite(raw.circuitBreakerThreshold)) {
    config.circuitBreakerThreshold = raw.circuitBreakerThreshold;
  }
  if (typeof raw.circuitBreakerCooldownMs === 'number' && Number.isFinite(raw.circuitBreakerCooldownMs)) {
    config.circuitBreakerCooldownMs = raw.circuitBreakerCooldownMs;
  }
  if (typeof raw.quorumCount === 'number' && Number.isFinite(raw.quorumCount)) {
    config.quorumCount = raw.quorumCount;
  }
  return config;
}

function validateTarget(target: FunnelTarget, seenIds: Set<string>): void {
  if (!target || typeof target !== 'object') throw new Error('Funnel target must be an object');
  if (typeof target.id !== 'string' || !target.id.trim()) throw new Error('Funnel target id is required');
  if (seenIds.has(target.id)) throw new Error(`Duplicate funnel target id '${target.id}'`);
  seenIds.add(target.id);
  if (typeof target.url !== 'string' || !target.url.trim()) {
    throw new Error(`Funnel target '${target.id}' requires a URL`);
  }
  if (target.method !== undefined && !VALID_TARGET_METHODS.has(target.method)) {
    throw new Error(`Funnel target '${target.id}' has an unsupported method`);
  }
  if (target.headers !== undefined) {
    if (typeof target.headers !== 'object' || target.headers === null || Array.isArray(target.headers)) {
      throw new Error(`Funnel target '${target.id}' headers must be an object`);
    }
    const entries = Object.entries(target.headers);
    if (entries.length > FUNNEL_MAX_HEADERS_PER_TARGET) {
      throw new Error(`Funnel target '${target.id}' exceeds the ${FUNNEL_MAX_HEADERS_PER_TARGET}-header cap`);
    }
    for (const [name, value] of entries) {
      if (typeof value !== 'string') throw new Error(`Funnel target '${target.id}' header '${name}' must be a string`);
      validateHeaderName(name);
      validateHeaderValue(name, value);
    }
  }
  if (target.authHeader !== undefined && typeof target.authHeader !== 'string') {
    throw new Error(`Funnel target '${target.id}' authHeader must be a string`);
  }
  if (target.authHeader !== undefined) validateHeaderValue('Authorization', target.authHeader);
  // Fail fast on targets the dispatch-time SSRF guard would always
  // block. Private/loopback destinations (and plain http) require the
  // explicit allowInternal opt-in; metadata/link-local never pass.
  const check = target.allowInternal === true
    ? checkOutboundUrl(target.url, { allowHttp: true, allowPrivate: false, blockMode: 'metadata-only' })
    : checkOutboundUrl(target.url, { allowHttp: false, allowPrivate: false, blockMode: 'public-only' });
  if (!check.ok) {
    throw new Error(`Invalid funnel target URL for '${target.id}': ${check.message}`);
  }
}

export class FunnelRegistry {
  private readonly methods = new Map<string, FunnelMethodConfig>();
  private readonly apiKeys = new Set<string>();

  constructor(options: FunnelRegistryOptions = {}) {
    if (options.apiKeys) {
      for (const key of options.apiKeys) this.addApiKey(key);
    }

    // Default API keys from environment if set
    const envKey = process.env.FUNNEL_API_KEY || process.env.AGENT_CAPABILITY_TOKEN;
    if (envKey) this.addApiKey(envKey);

    if (options.initialMethods) {
      for (const m of options.initialMethods) {
        this.registerMethod(m);
      }
    }
  }

  registerMethod(config: FunnelMethodConfig): void {
    if (!config.method || !config.method.trim()) {
      throw new Error('Method name is required');
    }
    if (config.method.trim().length > FUNNEL_MAX_METHOD_NAME_LENGTH) {
      throw new Error(`Method name exceeds the ${FUNNEL_MAX_METHOD_NAME_LENGTH}-character cap`);
    }
    if (!VALID_MODES.has(config.mode)) {
      throw new Error(`Unsupported funnel execution mode '${config.mode}'`);
    }
    const targets = config.targets ?? [];
    if (!Array.isArray(targets)) throw new Error('Funnel targets must be an array');
    if (targets.length > FUNNEL_MAX_TARGETS_PER_METHOD) {
      throw new Error(`Funnel method exceeds the ${FUNNEL_MAX_TARGETS_PER_METHOD}-target cap`);
    }
    const seenIds = new Set<string>();
    for (const target of targets) validateTarget(target, seenIds);
    this.methods.set(config.method.trim(), {
      ...config,
      method: config.method.trim()
    });
  }

  unregisterMethod(methodName: string): boolean {
    return this.methods.delete(methodName.trim());
  }

  getMethod(methodName: string): FunnelMethodConfig | undefined {
    return this.methods.get(methodName.trim());
  }

  listMethods(): FunnelMethodConfig[] {
    return Array.from(this.methods.values());
  }

  getActiveTargets(methodName: string): FunnelTarget[] {
    const config = this.getMethod(methodName);
    if (!config) return [];
    return config.targets.filter((t) => !Object.is(t.enabled, false));
  }

  addApiKey(key: string): void {
    if (key && key.trim()) this.apiKeys.add(key.trim());
  }

  /**
   * Timing-safe key check (#446): constant-time compare against
   * every configured key, accumulating the result so neither match
   * position nor key content leaks through timing. Fails closed
   * when no keys are configured.
   */
  validateKey(key?: string): boolean {
    if (!key || typeof key !== 'string') return false;
    if (this.apiKeys.size === 0) return false;
    const candidate = key.trim();
    let matched = false;
    for (const configured of this.apiKeys) {
      if (constantTimeKeyEqual(candidate, configured)) matched = true;
    }
    return matched;
  }
}
