import {
  checkOutboundUrlDeliverable,
  reportSsrfBlock,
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

function sanitizeDispatchHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!FORBIDDEN_DISPATCH_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

export class FableFunnelEngine {
  readonly registry: FunnelRegistry;
  private readonly fetcher: typeof fetch;
  private readonly lookupImpl?: DnsLookup;
  private readonly circuitBreakers = new Map<string, CircuitBreaker>();

  constructor(options: FableFunnelEngineOptions) {
    this.registry = options.registry;
    this.fetcher = options.fetcher ?? fetch;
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

    const timeoutMs = req.timeoutMs ?? methodConfig.timeoutMs ?? 5000;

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
            target.timeoutMs ?? timeoutMs,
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

        // Funnel targets are operator-registered internal backends, so
        // private/loopback destinations are legitimate here — but
        // cloud-metadata/link-local destinations never are, URL
        // credentials are never needed, and only http(s) may leave.
        const guard = await checkOutboundUrlDeliverable(urlObj.toString(), {
          allowHttp: true,
          blockMode: 'metadata-only',
          lookupImpl: this.lookupImpl,
        });
        if (!guard.ok) {
          reportSsrfBlock('funnel', guard.reason, urlObj.hostname);
          throw new SsrfBlockedError(guard.reason);
        }

        const httpMethod = target.method || (req.payload ? 'POST' : 'GET');
        const headers: Record<string, string> = sanitizeDispatchHeaders({
          'Content-Type': 'application/json',
          'X-Funnel-Trace-Id': req.traceId || crypto.randomUUID(),
          ...target.headers,
          ...req.headers
        });

        if (target.authHeader) {
          headers['Authorization'] = target.authHeader;
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        const onExternalAbort = () => controller.abort(externalSignal?.reason);
        if (externalSignal) {
          if (externalSignal.aborted) {
            clearTimeout(timeoutId);
            if (externalSignal.reason instanceof HedgedRequestCancelled) throw externalSignal.reason;
            throw new DOMException('Dispatch timed out', 'AbortError');
          }
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }

        try {
          const res = await this.fetcher(urlObj.toString(), {
            method: httpMethod,
            headers,
            body: req.payload && httpMethod !== 'GET' ? JSON.stringify(req.payload) : undefined,
            // A target must not bounce the dispatch (and its auth
            // header) to an unvalidated destination.
            redirect: 'error',
            signal: controller.signal
          });

          const durationMs = Math.round(performance.now() - start);
          const isSuccess = res.status >= 200 && res.status < 300;

          let data: unknown;
          const contentType = res.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            data = await res.json().catch(() => null);
          } else {
            const rawText = await res.text().catch(() => '');
            try {
              data = JSON.parse(rawText);
            } catch {
              data = rawText;
            }
          }

          if (!isSuccess) {
            throw new TargetHttpError(res.status);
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
        } catch (err) {
          if (controller.signal.reason instanceof HedgedRequestCancelled) throw controller.signal.reason;
          throw err;
        } finally {
          clearTimeout(timeoutId);
          if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
          }
        }
      });
    } catch (err: unknown) {
      const durationMs = Math.round(performance.now() - start);
      const cancelled = err instanceof HedgedRequestCancelled;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        targetId: target.id,
        targetName: target.name,
        url: target.url,
        statusCode: cancelled ? 499 : err instanceof SsrfBlockedError ? 403 : err instanceof TargetHttpError ? err.statusCode : isAbort ? 504 : 500,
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
