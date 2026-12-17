import {
  guardedFetch,
  discardBody,
  type DnsLookup,
  type SsrfBlockReason,
} from '../security/ssrf-guard';
import { CircuitBreaker, HedgedRequestCancelled } from './circuit-breaker';
import type { FunnelRegistry } from './registry';
import type {
  CircuitBreakerStats,
  FunnelDispatchRequest,
  FunnelMethodConfig,
  FunnelReceipt,
  FunnelTarget,
  TargetResult
} from './types';

class TargetHttpError extends Error {
  constructor(readonly statusCode: number) { super(`Target returned HTTP ${statusCode}`); }
}

export interface FableFunnelEngineOptions {
  registry: FunnelRegistry;
  fetcher?: typeof fetch;
  /** DNS seam for the SSRF guard's metadata-resolution check (tests). */
  lookupImpl?: DnsLookup;
}

class SsrfBlockedError extends Error {
  constructor(readonly reason: SsrfBlockReason) {
    super(`SSRF guard blocked funnel target (${reason})`);
  }
}

/** Headers a dispatch caller must never override: they would re-target or corrupt the request. */
const FORBIDDEN_DISPATCH_HEADERS = new Set(['host', 'content-length', 'connection']);

/**
 * Credential headers a dispatch caller may never inject (#446): target
 * credentials come from registration (authHeader / target headers), so
 * a key holder cannot relay their own credentials — or a victim's —
 * through the funnel to a registered target.
 */
const FORBIDDEN_CALLER_HEADERS = new Set([
  ...FORBIDDEN_DISPATCH_HEADERS,
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-funnel-trace-id',
]);

function sanitizeDispatchHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!FORBIDDEN_DISPATCH_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

function sanitizeCallerHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!FORBIDDEN_CALLER_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

/** Response body cap (#446): abort oversized target responses mid-stream. */
export const FUNNEL_MAX_RESPONSE_BYTES = 1024 * 1024;

export const FUNNEL_MIN_TIMEOUT_MS = 100;
export const FUNNEL_MAX_TIMEOUT_MS = 30_000;
export const FUNNEL_DEFAULT_TIMEOUT_MS = 5000;

/** Clamp caller/method timeouts so a dispatch cannot hold resources unboundedly. */
export function clampFunnelTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return FUNNEL_DEFAULT_TIMEOUT_MS;
  return Math.min(FUNNEL_MAX_TIMEOUT_MS, Math.max(FUNNEL_MIN_TIMEOUT_MS, Math.round(timeoutMs)));
}

class ResponseTooLargeError extends Error {
  constructor() {
    super(`Target response exceeded the ${FUNNEL_MAX_RESPONSE_BYTES}-byte cap`);
  }
}

/**
 * Read a guarded response body with a hard byte cap: chunks are
 * counted as they arrive and the stream is cancelled the moment the
 * cap is exceeded, so memory stays bounded regardless of what the
 * target sends (Content-Length is never trusted).
 */
async function readCappedBody(body: AsyncIterable<Uint8Array> | null): Promise<string> {
  if (!body) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const iterator = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const { done, value } = await iterator.next();
      if (done) break;
      total += value.byteLength;
      if (total > FUNNEL_MAX_RESPONSE_BYTES) throw new ResponseTooLargeError();
      chunks.push(value);
    }
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

export class FableFunnelEngine {
  readonly registry: FunnelRegistry;
  /** Injected fetch seam (tests); undefined uses the guard's pinned sender. */
  private readonly fetcher?: typeof fetch;
  private readonly lookupImpl?: DnsLookup;
  private readonly circuitBreakers = new Map<string, CircuitBreaker>();

  constructor(options: FableFunnelEngineOptions) {
    this.registry = options.registry;
    this.fetcher = options.fetcher;
    this.lookupImpl = options.lookupImpl;
  }

  private getCircuitBreaker(target: FunnelTarget, threshold?: number, cooldownMs?: number): CircuitBreaker {
    let cb = this.circuitBreakers.get(target.id);
    if (!cb) {
      cb = new CircuitBreaker({
        targetId: target.id,
        failureThreshold: threshold ?? 3,
        cooldownMs: cooldownMs ?? 10_000
      });
      this.circuitBreakers.set(target.id, cb);
    }
    return cb;
  }

  async dispatch(req: FunnelDispatchRequest): Promise<FunnelReceipt> {
    const traceId = req.traceId || crypto.randomUUID();
    const request = { ...req, traceId };
    const startedAt = new Date().toISOString();
    const startTime = performance.now();

    const methodConfig = this.registry.getMethod(req.method);
    if (!methodConfig) {
      return {
        traceId,
        method: req.method,
        mode: 'ALL_SETTLED',
        startedAt,
        totalDurationMs: Math.round(performance.now() - startTime),
        success: false,
        successfulCount: 0,
        failedCount: 0,
        results: [],
        error: `Unknown funnel method '${req.method}'`
      };
    }

    const targets = this.registry.getActiveTargets(req.method);
    if (targets.length === 0) {
      return {
        traceId,
        method: req.method,
        mode: methodConfig.mode,
        startedAt,
        totalDurationMs: Math.round(performance.now() - startTime),
        success: false,
        successfulCount: 0,
        failedCount: 0,
        results: [],
        error: `No active targets configured for method '${req.method}'`
      };
    }

    const timeoutMs = clampFunnelTimeoutMs(req.timeoutMs ?? methodConfig.timeoutMs ?? FUNNEL_DEFAULT_TIMEOUT_MS);

    if (methodConfig.mode === 'FIRST_SUCCESS') {
      return this.dispatchHedgedRace(request, methodConfig, targets, traceId, startedAt, startTime, timeoutMs);
    }

    return this.dispatchScatterGather(request, methodConfig, targets, traceId, startedAt, startTime, timeoutMs);
  }

  private async dispatchScatterGather(
    req: FunnelDispatchRequest,
    config: FunnelMethodConfig,
    targets: FunnelTarget[],
    traceId: string,
    startedAt: string,
    startTime: number,
    timeoutMs: number
  ): Promise<FunnelReceipt> {
    const promises = targets.map((target) =>
      this.executeTarget(target, req, timeoutMs, config.circuitBreakerThreshold, config.circuitBreakerCooldownMs)
    );

    const settled = await Promise.allSettled(promises);
    const results: TargetResult[] = settled.map((s, idx) => {
      if (s.status === 'fulfilled') return s.value;
      const target = targets[idx];
      return {
        targetId: target?.id ?? 'unknown',
        targetName: target?.name ?? 'unknown',
        url: target?.url ?? '',
        statusCode: 500,
        durationMs: 0,
        success: false,
        error: String(s.reason?.message || 'Execution error')
      };
    });

    const successfulCount = results.filter((r) => r.success).length;
    const failedCount = results.length - successfulCount;

    let overallSuccess = false;
    if (config.mode === 'QUORUM') {
      const required = config.quorumCount ?? (Math.floor(targets.length / 2) + 1);
      overallSuccess = successfulCount >= required;
    } else {
      // ALL_SETTLED: considered successful if at least one target succeeded without critical global failure
      overallSuccess = successfulCount > 0;
    }

    return {
      traceId,
      method: req.method,
      mode: config.mode,
      startedAt,
      totalDurationMs: Math.round(performance.now() - startTime),
      success: overallSuccess,
      successfulCount,
      failedCount,
      results
    };
  }

  private async dispatchHedgedRace(
    req: FunnelDispatchRequest,
    config: FunnelMethodConfig,
    targets: FunnelTarget[],
    traceId: string,
    startedAt: string,
    startTime: number,
    timeoutMs: number
  ): Promise<FunnelReceipt> {
    const parentController = new AbortController();
    const globalTimeout = setTimeout(() => parentController.abort(), timeoutMs);

    const results: TargetResult[] = [];
    let winningTargetId: string | undefined;

    try {
      const targetPromises = targets.map(async (target) => {
        const targetController = new AbortController();
        const onParentAbort = () => targetController.abort(parentController.signal.reason);
        parentController.signal.addEventListener('abort', onParentAbort, { once: true });

        try {
          const res = await this.executeTarget(
            target,
            req,
            clampFunnelTimeoutMs(target.timeoutMs ?? timeoutMs),
            config.circuitBreakerThreshold,
            config.circuitBreakerCooldownMs,
            targetController.signal
          );
          results.push(res);
          if (res.success && !winningTargetId) {
            winningTargetId = target.id;
            parentController.abort(new HedgedRequestCancelled()); // Cancel pending sibling requests immediately
          }
          return res;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const errRes: TargetResult = {
            targetId: target.id,
            targetName: target.name,
            url: target.url,
            statusCode: 500,
            durationMs: 0,
            success: false,
            error: msg
          };
          results.push(errRes);
          return errRes;
        } finally {
          parentController.signal.removeEventListener('abort', onParentAbort);
        }
      });

      await Promise.allSettled(targetPromises);
    } finally {
      clearTimeout(globalTimeout);
    }

    const successfulCount = results.filter((r) => r.success).length;
    const failedCount = results.length - successfulCount;

    return {
      traceId,
      method: req.method,
      mode: 'FIRST_SUCCESS',
      startedAt,
      totalDurationMs: Math.round(performance.now() - startTime),
      success: successfulCount > 0,
      successfulCount,
      failedCount,
      winningTargetId,
      results
    };
  }

  private async executeTarget(
    target: FunnelTarget,
    req: FunnelDispatchRequest,
    timeoutMs: number,
    threshold?: number,
    cooldownMs?: number,
    externalSignal?: AbortSignal
  ): Promise<TargetResult> {
    const cb = this.getCircuitBreaker(target, threshold, cooldownMs);
    const start = performance.now();

    if (!cb.canExecute()) {
      return {
        targetId: target.id,
        targetName: target.name,
        url: target.url,
        statusCode: 503,
        durationMs: 0,
        success: false,
        error: `Circuit breaker OPEN for target '${target.id}'`
      };
    }

    try {
      return await cb.execute(async () => {
        const urlObj = new URL(target.url);
        if (req.queryParams) {
          for (const [k, v] of Object.entries(req.queryParams)) {
            urlObj.searchParams.set(k, v);
          }
        }

        const httpMethod = target.method || (req.payload ? 'POST' : 'GET');
        const headers: Record<string, string> = sanitizeDispatchHeaders({
          'Content-Type': 'application/json',
          'X-Funnel-Trace-Id': req.traceId || crypto.randomUUID(),
          ...target.headers,
          ...sanitizeCallerHeaders(req.headers)
        });

        if (target.authHeader) {
          headers['Authorization'] = target.authHeader;
        }

        if (externalSignal?.aborted) {
          if (externalSignal.reason instanceof HedgedRequestCancelled) throw externalSignal.reason;
          throw new DOMException('Dispatch timed out', 'AbortError');
        }

        // Dispatch under the shared SSRF guard (#446, composing with
        // #420): literal + DNS validation before every connection,
        // pinned connect to validated addresses (no check-then-fetch
        // rebinding window), and bounded same-origin 307/308 redirects
        // with per-hop revalidation so a target cannot bounce the
        // dispatch — and its registered auth header — to an
        // unvalidated destination. Private/loopback destinations
        // require the target's explicit allowInternal opt-in;
        // metadata/link-local destinations are blocked either way.
        let res;
        try {
          res = await guardedFetch(
            urlObj.toString(),
            {
              method: httpMethod,
              headers,
              body: req.payload && httpMethod !== 'GET' ? JSON.stringify(req.payload) : undefined,
            },
            {
              surface: 'funnel',
              redirectPolicy: 'webhook',
              allowHttp: target.allowInternal === true,
              allowPrivate: false,
              blockMode: target.allowInternal === true ? 'metadata-only' : 'public-only',
              timeoutMs,
              signal: externalSignal,
              lookupImpl: this.lookupImpl,
              fetchImpl: this.fetcher,
            },
          );
        } catch (err) {
          if (externalSignal?.reason instanceof HedgedRequestCancelled) throw externalSignal.reason;
          throw err;
        }

        if (!res.ok) {
          throw new SsrfBlockedError(res.reason);
        }

        if (res.status < 200 || res.status >= 300) {
          await discardBody(res.body);
          throw new TargetHttpError(res.status);
        }
        let rawText: string;
        try {
          rawText = await readCappedBody(res.body);
        } catch (err) {
          if (externalSignal?.reason instanceof HedgedRequestCancelled) throw externalSignal.reason;
          throw err;
        }
        const durationMs = Math.round(performance.now() - start);

        let data: unknown;
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = null;
          }
        } else {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = rawText;
          }
        }

        return {
          targetId: target.id,
          targetName: target.name,
          url: target.url,
          statusCode: res.status,
          durationMs,
          success: true,
          data
        };
      });
    } catch (err: unknown) {
      const durationMs = Math.round(performance.now() - start);
      const cancelled = err instanceof HedgedRequestCancelled;
      const isAbort = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
      return {
        targetId: target.id,
        targetName: target.name,
        url: target.url,
        statusCode: cancelled ? 499 : err instanceof SsrfBlockedError ? 403 : err instanceof TargetHttpError ? err.statusCode : err instanceof ResponseTooLargeError ? 502 : isAbort ? 504 : 500,
        ...(cancelled ? { cancelled: true } : {}),
        durationMs,
        success: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  getCircuitBreakerStats(): CircuitBreakerStats[] {
    return Array.from(this.circuitBreakers.values()).map((cb) => cb.getStats());
  }

  resetCircuitBreaker(targetId: string): boolean {
    const cb = this.circuitBreakers.get(targetId);
    if (cb) {
      cb.reset();
      return true;
    }
    return false;
  }
}
