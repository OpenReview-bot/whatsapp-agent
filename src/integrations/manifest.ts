/**
 * #221 slice 1: the versioned integration manifest, parsed as data.
 *
 * An integration spec is untrusted input. This module turns it into a draft manifest or a list of
 * located errors, and it never touches the network, the filesystem or a model: every check is a pure
 * function of the spec and the registries passed in, so "no network call during import" (AC-26)
 * holds by construction and a test proves it.
 *
 * Decisions recorded on #221 (all A):
 * - Strict schema, versioned like the #208 capability contract; unknown fields reject the import.
 * - Typed refs: `capability:<id>` resolves against the capability registry (aliases included),
 *   `secret:<KEY>` follows the secret-proposals key grammar, `endpoint:<https-url>` is shape-checked
 *   only (reachability and SSRF enforcement belong to the #222 sandbox).
 * - A literal secret anywhere outside free text rejects the import, and the error names the field,
 *   never the value. Free text (descriptions) is scrubbed and every redaction becomes a finding.
 * - The risk review is deterministic and static. Blocking findings keep a draft unapprovable at the
 *   #223 gate; nothing here approves or activates anything.
 * - The canonical form sorts keys at every level, so the SHA-256 digest #223 binds approval to is
 *   stable across key order.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { resolveCapability as defaultResolveCapability } from '../agent/capability-contract';
import { scrubCredentials } from '../domain/credential-scrubber';

export const INTEGRATION_MANIFEST_VERSION = 1;
/** Bytes, measured before parsing, like every other bounded body in the runtime. */
export const MAX_INTEGRATION_SPEC_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const MAX_LIST = 64;
const MAX_NAME = 120;
const MAX_TEXT = 2000;
const BROAD_CAPABILITY_COUNT = 5;

const INTEGRATION_ID = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** Same grammar as src/security/secret-proposals.ts, so a ref names a key the proposal flow accepts. */
const SECRET_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;
const CREDENTIAL_QUERY_KEY = /^(?:api[_-]?key|key|token|access[_-]?token|secret|password|passwd|sig|signature|auth)$/i;

export type ToolEffect = 'read' | 'write' | 'destructive';
const TOOL_EFFECTS: readonly ToolEffect[] = ['read', 'write', 'destructive'];

export interface ManifestTool {
  name: string;
  effect: ToolEffect;
  description?: string;
  endpoint?: string;
  secret?: string;
}

export interface ManifestEndpoint {
  ref: string;
  purpose?: string;
}

export interface IntegrationManifest {
  manifestVersion: number;
  id: string;
  name: string;
  description?: string;
  capabilities: string[];
  secrets: string[];
  endpoints: ManifestEndpoint[];
  tools: ManifestTool[];
}

export type ManifestErrorCode =
  | 'too_large' | 'invalid_json' | 'too_deep' | 'not_object'
  | 'version_required' | 'invalid_version' | 'version_mismatch'
  | 'unknown_field' | 'missing_field' | 'invalid_type' | 'invalid_value' | 'too_long' | 'too_many'
  | 'duplicate' | 'malformed_ref' | 'unknown_capability' | 'undeclared_ref' | 'literal_secret';

export interface ManifestError {
  code: ManifestErrorCode;
  /** JSON path of the offending field, such as `tools[2].secret`. */
  path: string;
  message: string;
}

export type RiskSeverity = 'blocking' | 'warning' | 'info';

export interface RiskFinding {
  code: 'private_endpoint' | 'destructive_tool' | 'write_tool' | 'broad_capabilities'
    | 'free_text_redacted' | 'unused_secret' | 'unused_endpoint' | 'egress';
  severity: RiskSeverity;
  path: string;
  message: string;
}

export interface ManifestDraft {
  manifest: IntegrationManifest;
  /** SHA-256 of the canonical draft manifest; what #223 approval binds to. */
  manifestDigest: string;
  /** SHA-256 of the canonical submitted spec, so an author can match a draft to what they sent. */
  sourceDigest: string;
  risk: RiskFinding[];
  /** True when any finding is blocking: the draft exists but cannot be approved as is. */
  blocked: boolean;
}

export type ManifestImportResult =
  | { ok: true; draft: ManifestDraft }
  | { ok: false; errors: ManifestError[] };

export interface ManifestImportDeps {
  /** Capability lookup; defaults to the runtime registry (aliases resolve, #204). */
  resolveCapability?: (name: string) => { id: string } | undefined;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keys sorted at every level; arrays keep their order. The digest input. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): Json {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value).toSorted()) {
      const item = value[key];
      if (item !== undefined) out[key] = canonicalize(item);
    }
    return out;
  }
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

export function manifestDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function depthOf(value: unknown, depth = 0): number {
  if (depth > MAX_DEPTH) return depth;
  if (Array.isArray(value)) return value.reduce<number>((max, item) => Math.max(max, depthOf(item, depth + 1)), depth);
  if (isRecord(value)) return Object.values(value).reduce<number>((max, item) => Math.max(max, depthOf(item, depth + 1)), depth);
  return depth;
}

function shannonBitsPerChar(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * True when a structured value looks like a credential: something the scrubber would redact, or a
 * long unbroken token with high entropy and mixed character classes.
 */
export function looksLikeLiteralSecret(value: string): boolean {
  if (scrubCredentials(value) !== value) return true;
  for (const token of value.split(/[\s/?&=:#@,]+/)) {
    if (token.length < 24 || !/^[A-Za-z0-9+_.~-]+$/.test(token)) continue;
    const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((re) => re.test(token)).length;
    if (classes >= 2 && /\d/.test(token) && shannonBitsPerChar(token) >= 3.5) return true;
  }
  return false;
}

/** Loopback, private, link-local and metadata hosts, judged from the URL alone (no DNS). */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const family = isIP(host);
  if (family === 4) {
    const [a = 0, b = 0] = host.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (family === 6) {
    return host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:');
  }
  return false;
}

class Collector {
  readonly errors: ManifestError[] = [];
  readonly redactions: string[] = [];

  add(code: ManifestErrorCode, path: string, message: string): void {
    this.errors.push({ code, path, message });
  }

  /** Unknown keys reject the import: a field this runtime ignores is one #222 or #223 might honor. */
  onlyKeys(record: Record<string, unknown>, allowed: readonly string[], path: string): void {
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) this.add('unknown_field', path ? `${path}.${key}` : key, `Unknown field "${key}"`);
    }
  }

  /** A structured string: bounded, and never a literal credential. */
  structured(value: unknown, path: string, max: number, required: boolean): string | undefined {
    if (value === undefined) {
      if (required) this.add('missing_field', path, 'Field is required');
      return undefined;
    }
    if (typeof value !== 'string') {
      this.add('invalid_type', path, 'Expected a string');
      return undefined;
    }
    if (value.length > max) {
      this.add('too_long', path, `At most ${max} characters`);
      return undefined;
    }
    if (looksLikeLiteralSecret(value)) {
      this.add('literal_secret', path, 'Looks like a credential value; name it with a secret:<KEY> ref instead');
      return undefined;
    }
    return value;
  }

  /** Free text: scrubbed, and every redaction is recorded so the risk review can flag it. */
  freeText(value: unknown, path: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      this.add('invalid_type', path, 'Expected a string');
      return undefined;
    }
    if (value.length > MAX_TEXT) {
      this.add('too_long', path, `At most ${MAX_TEXT} characters`);
      return undefined;
    }
    const scrubbed = scrubCredentials(value);
    if (scrubbed !== value) this.redactions.push(path);
    return scrubbed;
  }

  list(value: unknown, path: string): unknown[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.add('invalid_type', path, 'Expected a list');
      return [];
    }
    if (value.length > MAX_LIST) {
      this.add('too_many', path, `At most ${MAX_LIST} entries`);
      return [];
    }
    return value;
  }
}

function parseSecretRef(value: string, path: string, c: Collector): string | undefined {
  const key = value.startsWith('secret:') ? value.slice('secret:'.length) : undefined;
  if (key === undefined || !SECRET_KEY.test(key)) {
    c.add('malformed_ref', path, 'Expected secret:<KEY> with an upper-case key name');
    return undefined;
  }
  return value;
}

function parseEndpointRef(value: string, path: string, c: Collector): string | undefined {
  const raw = value.startsWith('endpoint:') ? value.slice('endpoint:'.length) : undefined;
  let url: URL | undefined;
  try {
    url = raw === undefined ? undefined : new URL(raw);
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== 'https:' || !url.hostname || url.hash) {
    c.add('malformed_ref', path, 'Expected endpoint:<https-url> with no fragment');
    return undefined;
  }
  if (url.username || url.password || [...url.searchParams.keys()].some((key) => CREDENTIAL_QUERY_KEY.test(key))) {
    c.add('literal_secret', path, 'Endpoint carries credentials; name them with a secret:<KEY> ref instead');
    return undefined;
  }
  return `endpoint:${url.href}`;
}

function parseCapabilityRef(value: string, path: string, c: Collector, resolve: NonNullable<ManifestImportDeps['resolveCapability']>): string | undefined {
  const name = value.startsWith('capability:') ? value.slice('capability:'.length) : undefined;
  if (name === undefined || !/^[a-z][a-z0-9_:-]{0,63}$/.test(name)) {
    c.add('malformed_ref', path, 'Expected capability:<id>');
    return undefined;
  }
  const declaration = resolve(name);
  if (!declaration) {
    c.add('unknown_capability', path, `No capability named "${name}"`);
    return undefined;
  }
  // Aliases resolve to the canonical id, so two spellings of one capability digest the same.
  return `capability:${declaration.id}`;
}

function refList(
  value: unknown, path: string, c: Collector, parse: (item: string, itemPath: string) => string | undefined
): string[] {
  const out: string[] = [];
  c.list(value, path).forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== 'string') {
      c.add('invalid_type', itemPath, 'Expected a string ref');
      return;
    }
    const parsed = parse(item, itemPath);
    if (parsed === undefined) return;
    if (out.includes(parsed)) c.add('duplicate', itemPath, 'Listed twice');
    else out.push(parsed);
  });
  return out;
}

function parseVersion(value: unknown, c: Collector): number | undefined {
  if (value === undefined || value === null || value === '') {
    c.add('version_required', 'manifestVersion', 'A spec must name its manifest version');
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    c.add('invalid_version', 'manifestVersion', 'Expected a positive whole number');
    return undefined;
  }
  if (value !== INTEGRATION_MANIFEST_VERSION) {
    c.add('version_mismatch', 'manifestVersion', `This runtime reads manifest version ${INTEGRATION_MANIFEST_VERSION}`);
    return undefined;
  }
  return value;
}

function parseManifest(spec: Record<string, unknown>, c: Collector, deps: ManifestImportDeps): IntegrationManifest | undefined {
  c.onlyKeys(spec, ['manifestVersion', 'id', 'name', 'description', 'capabilities', 'secrets', 'endpoints', 'tools'], '');
  const manifestVersion = parseVersion(spec.manifestVersion, c);
  const id = c.structured(spec.id, 'id', 64, true);
  if (id !== undefined && !INTEGRATION_ID.test(id)) c.add('invalid_value', 'id', 'Lower-case letters, digits and dashes, 3 to 64 characters');
  const name = c.structured(spec.name, 'name', MAX_NAME, true);
  const description = c.freeText(spec.description, 'description');
  const resolve = deps.resolveCapability ?? defaultResolveCapability;
  const capabilities = refList(spec.capabilities, 'capabilities', c, (item, path) => parseCapabilityRef(item, path, c, resolve));
  const secrets = refList(spec.secrets, 'secrets', c, (item, path) => parseSecretRef(item, path, c));

  const endpoints: ManifestEndpoint[] = [];
  c.list(spec.endpoints, 'endpoints').forEach((raw, index) => {
    const path = `endpoints[${index}]`;
    if (!isRecord(raw)) {
      c.add('invalid_type', path, 'Expected an object');
      return;
    }
    c.onlyKeys(raw, ['ref', 'purpose'], path);
    const refText = raw.ref;
    if (typeof refText !== 'string') {
      c.add(refText === undefined ? 'missing_field' : 'invalid_type', `${path}.ref`, 'Expected an endpoint ref');
      return;
    }
    const ref = parseEndpointRef(refText, `${path}.ref`, c);
    const purpose = c.freeText(raw.purpose, `${path}.purpose`);
    if (ref === undefined) return;
    if (endpoints.some((endpoint) => endpoint.ref === ref)) {
      c.add('duplicate', `${path}.ref`, 'Listed twice');
      return;
    }
    endpoints.push(purpose === undefined ? { ref } : { ref, purpose });
  });

  const tools: ManifestTool[] = [];
  c.list(spec.tools, 'tools').forEach((raw, index) => {
    const path = `tools[${index}]`;
    if (!isRecord(raw)) {
      c.add('invalid_type', path, 'Expected an object');
      return;
    }
    c.onlyKeys(raw, ['name', 'effect', 'description', 'endpoint', 'secret'], path);
    const toolName = c.structured(raw.name, `${path}.name`, 64, true);
    if (toolName !== undefined && !TOOL_NAME.test(toolName)) c.add('invalid_value', `${path}.name`, 'Lower-case snake_case, up to 64 characters');
    if (toolName !== undefined && tools.some((tool) => tool.name === toolName)) c.add('duplicate', `${path}.name`, 'Tool name used twice');
    const effect = raw.effect;
    if (typeof effect !== 'string' || !TOOL_EFFECTS.some((known) => known === effect)) {
      c.add(effect === undefined ? 'missing_field' : 'invalid_value', `${path}.effect`, 'One of read, write, destructive');
    }
    const toolDescription = c.freeText(raw.description, `${path}.description`);
    const endpointRef = raw.endpoint === undefined ? undefined
      : typeof raw.endpoint === 'string' ? parseEndpointRef(raw.endpoint, `${path}.endpoint`, c)
      : (c.add('invalid_type', `${path}.endpoint`, 'Expected an endpoint ref'), undefined);
    if (endpointRef !== undefined && !endpoints.some((endpoint) => endpoint.ref === endpointRef)) {
      c.add('undeclared_ref', `${path}.endpoint`, 'Declare the endpoint under endpoints first');
    }
    const secretRef = raw.secret === undefined ? undefined
      : typeof raw.secret === 'string' ? parseSecretRef(raw.secret, `${path}.secret`, c)
      : (c.add('invalid_type', `${path}.secret`, 'Expected a secret ref'), undefined);
    if (secretRef !== undefined && !secrets.includes(secretRef)) {
      c.add('undeclared_ref', `${path}.secret`, 'Declare the secret under secrets first');
    }
    const parsedEffect = TOOL_EFFECTS.find((known) => known === effect);
    if (toolName === undefined || parsedEffect === undefined) return;
    tools.push({
      name: toolName,
      effect: parsedEffect,
      ...(toolDescription === undefined ? {} : { description: toolDescription }),
      ...(endpointRef === undefined ? {} : { endpoint: endpointRef }),
      ...(secretRef === undefined ? {} : { secret: secretRef }),
    });
  });

  if (manifestVersion === undefined || id === undefined || name === undefined || c.errors.length > 0) return undefined;
  return {
    manifestVersion, id, name,
    ...(description === undefined ? {} : { description }),
    capabilities, secrets, endpoints, tools,
  };
}

/** Deterministic static review: a pure function of the draft and the redactions made while parsing. */
export function reviewManifestRisk(manifest: IntegrationManifest, redactedPaths: readonly string[] = []): RiskFinding[] {
  const findings: RiskFinding[] = [];
  const hosts = new Set<string>();
  manifest.endpoints.forEach((endpoint, index) => {
    const url = new URL(endpoint.ref.slice('endpoint:'.length));
    hosts.add(url.hostname);
    if (isPrivateHost(url.hostname)) {
      findings.push({ code: 'private_endpoint', severity: 'blocking', path: `endpoints[${index}].ref`, message: `${url.hostname} is a private, loopback or internal address` });
    }
    if (!manifest.tools.some((tool) => tool.endpoint === endpoint.ref)) {
      findings.push({ code: 'unused_endpoint', severity: 'info', path: `endpoints[${index}].ref`, message: 'No tool calls this endpoint' });
    }
  });
  for (const host of [...hosts].toSorted()) {
    findings.push({ code: 'egress', severity: 'info', path: 'endpoints', message: `Sends requests to ${host}` });
  }
  manifest.tools.forEach((tool, index) => {
    if (tool.effect === 'destructive') {
      findings.push({ code: 'destructive_tool', severity: 'warning', path: `tools[${index}]`, message: `${tool.name} can delete or overwrite data; each call needs owner approval` });
    } else if (tool.effect === 'write') {
      findings.push({ code: 'write_tool', severity: 'warning', path: `tools[${index}]`, message: `${tool.name} changes data in the external system` });
    }
  });
  manifest.secrets.forEach((secret, index) => {
    if (!manifest.tools.some((tool) => tool.secret === secret)) {
      findings.push({ code: 'unused_secret', severity: 'info', path: `secrets[${index}]`, message: 'Requested but no tool uses it' });
    }
  });
  if (manifest.capabilities.length > BROAD_CAPABILITY_COUNT) {
    findings.push({ code: 'broad_capabilities', severity: 'warning', path: 'capabilities', message: `Asks for ${manifest.capabilities.length} capabilities` });
  }
  for (const path of redactedPaths) {
    findings.push({ code: 'free_text_redacted', severity: 'warning', path, message: 'A credential-looking value was removed from this text' });
  }
  return findings;
}

/**
 * Parse an integration spec (raw JSON text or an already-parsed value) into a draft manifest. Pure and
 * network-free: no I/O beyond the registries in `deps`. Errors are located and never echo a value.
 */
export function importIntegrationSpec(input: unknown, deps: ManifestImportDeps = {}): ManifestImportResult {
  const c = new Collector();
  let spec: unknown = input;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > MAX_INTEGRATION_SPEC_BYTES) {
      return { ok: false, errors: [{ code: 'too_large', path: '', message: `At most ${MAX_INTEGRATION_SPEC_BYTES} bytes` }] };
    }
    try {
      spec = JSON.parse(input);
    } catch {
      return { ok: false, errors: [{ code: 'invalid_json', path: '', message: 'Not valid JSON' }] };
    }
  }
  if (!isRecord(spec)) return { ok: false, errors: [{ code: 'not_object', path: '', message: 'Expected a JSON object' }] };
  if (depthOf(spec) > MAX_DEPTH) return { ok: false, errors: [{ code: 'too_deep', path: '', message: `Nested more than ${MAX_DEPTH} levels` }] };
  const manifest = parseManifest(spec, c, deps);
  if (!manifest) return { ok: false, errors: c.errors };
  const risk = reviewManifestRisk(manifest, c.redactions);
  return {
    ok: true,
    draft: {
      manifest,
      manifestDigest: manifestDigest(manifest),
      sourceDigest: manifestDigest(spec),
      risk,
      blocked: risk.some((finding) => finding.severity === 'blocking'),
    },
  };
}
