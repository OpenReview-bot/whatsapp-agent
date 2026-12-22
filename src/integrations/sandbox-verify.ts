/**
 * #222: sandbox verification of an imported integration manifest draft.
 *
 * Decisions recorded on #222 (the brief's recommended picks 1 to 6):
 * 1. Verification runs against the exact imported manifest (its digest), and the verdict gates
 *    activation (#223). Import itself stays network-free (#221, AC-26), so verification is its own
 *    owner step.
 * 2. Destinations are the manifest's declared endpoints only, through the SSRF guard in public-only
 *    mode: no private, loopback, metadata or link-local address, DNS checked before connect and the
 *    connection pinned to the checked addresses.
 * 3. Writes go to fixtures only. The sandbox transport refuses every method but GET; each write or
 *    destructive tool is proven refused with a synthetic fixture payload. No credentials are sent.
 * 4. Bounds are platform limits (timeout, response bytes, endpoints per run); manifest v1 declares
 *    none, and a later manifest version may only lower them.
 * 5. One circuit breaker per host with a single half-open probe bounds repeated failures.
 * 6. A failed verification blocks activation only; it never touches an active revision.
 */
import { CircuitBreaker } from '../funnel/circuit-breaker';
import {
  guardedFetch, pinnedSender, readBodyCapped, type DnsLookup, type GuardedSender, type SsrfBlockReason,
} from '../security/ssrf-guard';
import type { IntegrationManifest } from './manifest';

/** Platform bounds. A manifest may only lower these, never raise them. */
export const SANDBOX_PROBE_TIMEOUT_MS = 5_000;
export const SANDBOX_MAX_RESPONSE_BYTES = 64 * 1024;
export const SANDBOX_MAX_ENDPOINTS = 16;
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 60_000;

export type SandboxCheckKind = 'destination' | 'probe' | 'output' | 'write_denied' | 'breaker' | 'bounds';

export type SandboxCheckCode =
  | 'ok'
  | SsrfBlockReason
  | 'endpoint_not_declared'
  | 'timeout'
  | 'network_error'
  | 'output_too_large'
  | 'server_error'
  | 'breaker_open'
  | 'write_reached_transport'
  | 'too_many_endpoints';

export interface SandboxCheck {
  kind: SandboxCheckKind;
  /** The endpoint ref or tool name the check is about. */
  subject: string;
  passed: boolean;
  code: SandboxCheckCode;
  /** HTTP status of a completed probe; any non-5xx answer proves the destination answers safely. */
  status?: number;
}

export interface SandboxVerificationReport {
  manifestDigest: string;
  verdict: 'passed' | 'failed';
  checks: SandboxCheck[];
  startedAt: number;
  finishedAt: number;
}

export interface SandboxVerifierDeps {
  /** Connects only to guard-validated addresses; defaults to the pinned sender. Injected in tests. */
  sender?: GuardedSender;
  lookup?: DnsLookup;
  now?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const endpointUrl = (ref: string): string | undefined => (ref.startsWith('endpoint:') ? ref.slice('endpoint:'.length) : undefined);

/**
 * The sandbox transport: GET only, never a request body, never an authorization header.
 * Anything else is refused before it can reach the network.
 */
export class SandboxWriteRefused extends Error {
  constructor(readonly method: string) { super(`Sandbox refuses ${method} requests`); }
}

export function sandboxSender(inner: GuardedSender): GuardedSender {
  return async (request) => {
    if (request.method !== 'GET' || request.body !== undefined) throw new SandboxWriteRefused(request.method);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (!/^(authorization|cookie|proxy-authorization)$/i.test(key)) headers[key] = value;
    }
    return inner({ ...request, headers });
  };
}

export class SandboxVerifier {
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(private readonly deps: SandboxVerifierDeps = {}) {}

  private breakerFor(host: string): CircuitBreaker {
    let breaker = this.breakers.get(host);
    if (!breaker) {
      breaker = new CircuitBreaker({ targetId: `integration:${host}`, failureThreshold: BREAKER_FAILURES, cooldownMs: BREAKER_COOLDOWN_MS });
      this.breakers.set(host, breaker);
    }
    return breaker;
  }

  async verify(manifest: IntegrationManifest, manifestDigest: string): Promise<SandboxVerificationReport> {
    const now = this.deps.now ?? Date.now;
    const startedAt = now();
    const checks: SandboxCheck[] = [];
    const declared = new Set(manifest.endpoints.map(endpoint => endpoint.ref));
    const refs = [...new Set([...declared, ...manifest.tools.flatMap(tool => (tool.endpoint ? [tool.endpoint] : []))])];

    if (refs.length > SANDBOX_MAX_ENDPOINTS) {
      checks.push({ kind: 'bounds', subject: 'endpoints', passed: false, code: 'too_many_endpoints' });
    } else {
      for (const ref of refs) checks.push(...await this.verifyEndpoint(ref, declared));
    }
    for (const tool of manifest.tools) {
      if (tool.effect === 'read') continue;
      checks.push(await this.verifyWriteRefused(tool.name, tool.endpoint));
    }
    return {
      manifestDigest,
      verdict: checks.length > 0 && checks.every(check => check.passed) ? 'passed' : 'failed',
      checks,
      startedAt,
      finishedAt: now(),
    };
  }

  private async verifyEndpoint(ref: string, declared: ReadonlySet<string>): Promise<SandboxCheck[]> {
    const url = endpointUrl(ref);
    if (!url || !declared.has(ref)) {
      return [{ kind: 'destination', subject: ref, passed: false, code: 'endpoint_not_declared' }];
    }
    let host: string;
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return [{ kind: 'destination', subject: ref, passed: false, code: 'invalid_url' }];
    }
    const breaker = this.breakerFor(host);
    if (!breaker.canExecute()) {
      return [{ kind: 'breaker', subject: ref, passed: false, code: 'breaker_open' }];
    }
    const timeoutMs = Math.min(this.deps.timeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS, SANDBOX_PROBE_TIMEOUT_MS);
    const maxBytes = Math.min(this.deps.maxResponseBytes ?? SANDBOX_MAX_RESPONSE_BYTES, SANDBOX_MAX_RESPONSE_BYTES);
    const sender = sandboxSender(this.deps.sender ?? pinnedSender);
    type Outcome = SandboxCheck[];
    try {
      return await breaker.execute<Outcome>(async () => {
        let result;
        try {
          result = await guardedFetch(url, { method: 'GET', headers: { Accept: 'application/json, */*' } }, {
            surface: 'integration-sandbox',
            // Public-only always: the guard's test-mode default must never loosen an imported endpoint.
            allowPrivate: false,
            allowHttp: false,
            blockMode: 'public-only',
            redirectPolicy: 'none',
            timeoutMs,
            ...(this.deps.lookup ? { lookupImpl: this.deps.lookup } : {}),
            senderImpl: sender,
          });
        } catch (error) {
          const code: SandboxCheckCode = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'network_error';
          throw new ProbeFailure([{ kind: 'probe', subject: ref, passed: false, code }]);
        }
        if (!result.ok) {
          // A blocked destination is the manifest's fault, not the host's: it never counts against the breaker.
          return [{ kind: 'destination', subject: ref, passed: false, code: result.reason, ...(result.status !== undefined ? { status: result.status } : {}) }];
        }
        const destination: SandboxCheck = { kind: 'destination', subject: ref, passed: true, code: 'ok' };
        try {
          await readBodyCapped(result.body, maxBytes);
        } catch {
          return [destination, { kind: 'output', subject: ref, passed: false, code: 'output_too_large', status: result.status }];
        }
        if (result.status >= 500) {
          throw new ProbeFailure([destination, { kind: 'probe', subject: ref, passed: false, code: 'server_error', status: result.status }]);
        }
        return [destination, { kind: 'probe', subject: ref, passed: true, code: 'ok', status: result.status }];
      });
    } catch (error) {
      if (error instanceof ProbeFailure) return error.checks;
      return [{ kind: 'breaker', subject: ref, passed: false, code: 'breaker_open' }];
    }
  }

  /** Proves the sandbox transport refuses a write with a synthetic fixture before any connection. */
  private async verifyWriteRefused(tool: string, ref: string | undefined): Promise<SandboxCheck> {
    let reached = false;
    const probe = sandboxSender(async () => {
      reached = true;
      return { status: 200, headers: { get: () => null }, body: null };
    });
    try {
      await probe({
        url: (ref && endpointUrl(ref)) ?? 'https://sandbox.invalid/',
        addresses: [], host: 'sandbox.invalid', isIpLiteral: false,
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixture: true, tool }), signal: AbortSignal.timeout(1_000),
      });
    } catch (error) {
      if (error instanceof SandboxWriteRefused && !reached) return { kind: 'write_denied', subject: tool, passed: true, code: 'ok' };
    }
    return { kind: 'write_denied', subject: tool, passed: false, code: 'write_reached_transport' };
  }
}

/** Carries a failed probe's checks out of the breaker so the failure still counts against it. */
class ProbeFailure extends Error {
  constructor(readonly checks: SandboxCheck[]) { super('sandbox probe failed'); }
}
