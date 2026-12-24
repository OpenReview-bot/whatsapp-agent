/**
 * Liveness, readiness and Meta phone health routes, moved out of api.ts (#270) with no behavior
 * change. Every check is a real probe (#451), Meta phone health keeps an explicit freshness and
 * transition record (#413), and the cached tier feeds the outbound number health (#719).
 */
import type { ApiDependencies } from './api';
import type { DashboardAuth } from './dashboard-auth';
import { type Hono, type Context } from 'hono';
import type { OutboundMetaTierInput } from '../domain/outbound-budget';
import {
  RECYCLE_WINDOW_MS,
  evaluateMuteSignal,
  evaluateStuckConnecting,
  type MuteEvaluation,
} from '../transport/mute-signal';
import type { TransportHealthSnapshot } from '../transport/transport-health-store';
import { diffPhoneHealth, type MetaPhoneHealth } from '../transport/meta-error';
import { MetaCloudTransportError } from '../transport/meta-cloud-api';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

/** Latest of the present timestamps, or null when none is known. */
function maxTimestamp(...values: (number | null | undefined)[]): number | null {
  const present = values.filter((value): value is number => typeof value === 'number');
  return present.length ? Math.max(...present) : null;
}

/** What the health routes read from createApiServer. */
export interface RuntimeHealthRoutesContext {
  isVerifiedDashboardOwner: DashboardAuth;
}

/** Registers the probes and returns the readers the status routes share. */
export function registerRuntimeHealthRoutes(app: Hono, deps: ApiDependencies, context: RuntimeHealthRoutesContext) {
  const { isVerifiedDashboardOwner } = context;

  // Liveness & Readiness Probes (#451: truthful health — every check is a
  // real probe, every failure carries a cause and a runbook, and no payload
  // ever carries message targets such as chat ids or phone numbers).
  type HealthCause = 'config' | 'unavailable' | 'degraded';
  interface HealthFailure { check: string; cause: HealthCause; runbook: string }
  const INBOUND_BACKLOG_DEGRADED_MS = 15 * 60_000;

  const handleLiveness = (c: Context) => {
    const probe = deps.memoryStore.probeDatabase();
    const failures: HealthFailure[] = [];
    if (!probe.ok) {
      failures.push({
        check: 'database',
        cause: probe.cause,
        runbook: probe.cause === 'config'
          ? 'The database answers but records no schema version from this app. Point DATA_DIR at the app data directory or restore a backup, then restart.'
          : 'The database did not answer a probe query. Check the data directory is writable and the disk is not full, then restart the process.',
      });
    }
    const isHealthy = probe.ok;
    return c.json({
      status: isHealthy ? 'ok' : 'unhealthy',
      uptimeSeconds: Math.round(process.uptime()),
      database: isHealthy ? 'available' : 'unavailable',
      checks: {
        database: {
          status: isHealthy ? 'pass' : 'fail',
          ...(probe.ok ? {} : { cause: probe.cause, runbook: failures[0]?.runbook }),
        },
        // Schema detail is operator information; unauthenticated probes get
        // status, cause and runbook only.
        ...(probe.ok && isVerifiedDashboardOwner(c) ? { schema: { status: 'pass', stores: probe.schemaVersions } } : {}),
      },
      failures,
      timestamp: Date.now()
    }, isHealthy ? 200 : 503);
  };
  app.get('/health', handleLiveness);
  app.get('/api/health', handleLiveness);
  app.get('/healthz', handleLiveness);
  app.get('/api/healthz', handleLiveness);

  /**
   * #451: merge durable transport facts (TransportHealthStore) with the
   * client's in-memory liveness. The durable store wins where it has data —
   * it survives restarts — and the client's state stays authoritative for
   * the current connection state.
   */
  const transportHealthFacts = (now: number) => {
    const transportMode = deps.transportMode ?? 'baileys';
    const state = deps.whatsappClient && typeof deps.whatsappClient.getState === 'function'
      ? deps.whatsappClient.getState()
      : { state: 'disconnected' as const, updatedAt: now };
    const liveness = deps.whatsappClient?.getLiveness?.();
    let snapshot: TransportHealthSnapshot;
    let evidence: { sends: { sentAt: number; ackLevel: 0 }[]; transportFailures: { failedAt: number }[] } = { sends: [], transportFailures: [] };
    let recycleAttemptsInWindow = 0;
    let alertActive = false;
    try {
      const store = deps.memoryStore.getTransportHealthStore();
      snapshot = store.snapshot();
      evidence = deps.memoryStore.getSendLedger().getMuteEvidence(now);
      recycleAttemptsInWindow = store.recycleAttempts(now - RECYCLE_WINDOW_MS).length;
      alertActive = snapshot.alertActiveSince !== null;
    } catch (err) {
      logEvent('warn', 'readiness_transport_facts_failed', { error: describeErrorDetail(err) });
      snapshot = { state: 'disconnected', stateChangedAt: 0, lastInboundAt: null, lastReceiptAt: null, alertActiveSince: null, alertEpisodeStartedAt: null };
    }
    const stateChangedAt = snapshot.state === state.state && snapshot.stateChangedAt > 0
      ? snapshot.stateChangedAt
      : (liveness?.state === state.state ? liveness.stateChangedAt : state.updatedAt);
    const connectedSince = transportMode === 'meta-cloud'
      ? (snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : null)
      : state.state === 'connected'
        ? (snapshot.state === 'connected' && snapshot.stateChangedAt > 0 ? snapshot.stateChangedAt : (liveness?.connectedAt ?? state.updatedAt))
        : null;
    const evaluation: MuteEvaluation = evaluateMuteSignal({
      now,
      mode: transportMode,
      state: transportMode === 'meta-cloud' ? 'meta-cloud' : state.state,
      connectedSince,
      lastInboundAt: maxTimestamp(snapshot.lastInboundAt, liveness?.lastInboundAt),
      lastReceiptAt: maxTimestamp(snapshot.lastReceiptAt, liveness?.lastReceiptAt),
      sends: evidence.sends,
      transportFailures: evidence.transportFailures,
    });
    const stuck = evaluateStuckConnecting({ now, state: state.state, stateChangedAt });
    // #494: egress proxy facts ride the same merge — the client's agent
    // outcomes are the live evidence, credential-free by construction.
    const egressProxy = deps.whatsappClient?.getEgressProxyStatus?.()
      ?? { configured: false, state: 'none' as const };
    return { transportMode, state, evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy };
  };

  const handleReadiness = (c: Context) => {
    const now = Date.now();
    const probe = deps.memoryStore.probeDatabase();
    let dbOk = probe.ok;
    let chatsCount = 0;
    let ledger: { oldestUncertainAgeMs: number; oldestPendingInboundAgeMs: number; pendingInboundCount: number } | null = null;
    if (dbOk) {
      try {
        chatsCount = deps.memoryStore.listChats().length;
        const pending = deps.memoryStore.getInboundJobLedger().getPendingSummary(now);
        ledger = {
          oldestUncertainAgeMs: deps.memoryStore.getSendLedger().getDiagnosticsSummary(now).oldestUncertainAgeMs,
          oldestPendingInboundAgeMs: pending.oldestPendingAgeMs,
          pendingInboundCount: pending.pendingCount,
        };
      } catch (err) {
        // The probe answered but real queries fail: readiness must not
        // claim ready on a datastore it cannot actually use.
        logEvent('warn', 'readiness_database_check_failed', { error: describeErrorDetail(err) });
        dbOk = false;
      }
    }

    const { transportMode, state, evaluation, stuck, recycleAttemptsInWindow, alertActive, egressProxy } = transportHealthFacts(now);
    // WA-010: readiness must reflect the serving channel, not the datastore
    // alone. Baileys serves only when connected; meta-cloud is a stateless
    // webhook channel, so mode configuration is the readiness signal and
    // outbound credential validity is enforced per send. #413: a RED Meta
    // quality rating means Meta restricts sending, so the channel is not
    // ready; stale or unavailable health stays ready but is named below.
    // #451: a mute channel (connected but not moving messages) is not ready
    // in either mode — the watchdog recycles Baileys sockets and alerts on
    // Meta silence, and readiness must say so while it lasts.
    if (transportMode === 'meta-cloud' && deps.metaPhoneHealth
      && (!metaHealthCache || Date.now() - metaHealthCache.atMs >= META_HEALTH_TTL_MS)) {
      void refreshMetaHealth();
    }
    const metaQualityRed = transportMode === 'meta-cloud' && lastGoodMetaHealth?.qualityRating === 'RED';
    const channelReady = transportMode === 'meta-cloud'
      ? !metaQualityRed && !evaluation.mute
      : state.state === 'connected' && !evaluation.mute;
    const backlogStuck = ledger !== null && ledger.oldestPendingInboundAgeMs > INBOUND_BACKLOG_DEGRADED_MS;
    const isReady = dbOk && channelReady && !backlogStuck;

    const failures: HealthFailure[] = [];
    if (!dbOk) {
      failures.push({
        check: 'database',
        cause: probe.ok ? 'unavailable' : probe.cause,
        runbook: !probe.ok && probe.cause === 'config'
          ? 'The database answers but records no schema version from this app. Point DATA_DIR at the app data directory or restore a backup, then restart.'
          : 'The database did not answer a probe query. Check the data directory is writable and the disk is not full, then restart the process.',
      });
    }
    if (transportMode === 'baileys' && state.state !== 'connected') {
      failures.push({
        check: 'transport',
        cause: state.state === 'failed' ? 'config' : 'unavailable',
        runbook: state.state === 'failed'
          ? 'The WhatsApp session ended terminally (logged out or forbidden). Re-pair the device from the dashboard; the watchdog never auto-restarts terminal states.'
          : 'The WhatsApp socket is not connected. Check network reachability and the session state on the dashboard; reconnects run automatically within their bounded budget.',
      });
    }
    // #494: a configured proxy that is invalid or unreachable is its own
    // readiness failure with its own runbook — "socket not connected"
    // alone would send the owner debugging the session instead of the
    // proxy. The socket fails closed, so channelReady already excludes
    // this state; the failure entry names why.
    if (transportMode === 'baileys' && egressProxy.configured && egressProxy.state !== 'reachable' && egressProxy.state !== 'unknown') {
      failures.push({
        check: 'transport.proxy',
        cause: egressProxy.state === 'invalid' ? 'config' : 'unavailable',
        runbook: egressProxy.state === 'invalid'
          ? 'The egress proxy configuration is invalid and the socket refuses to connect directly. Fix WA_EGRESS_PROXY_URL (http, https, socks5 or socks5h) or unset it, then restart.'
          : 'The configured egress proxy cannot tunnel to WhatsApp and the socket fails closed instead of connecting directly. Check the proxy process, its credentials and its own egress, or unset WA_EGRESS_PROXY_URL to restore direct egress.',
      });
    }
    if (stuck.stuck) {
      failures.push({
        check: 'transport.stuck-connecting',
        cause: 'degraded',
        runbook: 'The socket has been connecting past the stuck deadline. The watchdog recycles it (bounded); if this persists, check network reachability and restart the process.',
      });
    }
    if (evaluation.mute) {
      failures.push({
        check: 'transport.mute',
        cause: 'degraded',
        runbook: transportMode === 'meta-cloud'
          ? 'Meta webhooks have been silent while sends fail at the transport layer. Verify the webhook subscription and callback URL in the Meta app, and check the phone number health below.'
          : 'The socket reports connected but no inbound message or receipt has confirmed flow within the mute window while sends go unacknowledged. The watchdog recycles the socket (bounded); if the alert is active, check the phone connection and restart the process.',
      });
    }
    if (metaQualityRed) {
      failures.push({
        check: 'transport.meta-quality',
        cause: 'degraded',
        runbook: 'Meta rates this phone number RED and restricts sending. Review quality signals and messaging limits in WhatsApp Manager.',
      });
    }
    if (backlogStuck) {
      failures.push({
        check: 'inbound.backlog',
        cause: 'degraded',
        runbook: 'Inbound jobs have been pending past the backlog threshold, so message processing is stalled. Check the process logs for inbound recovery errors and restart if the stall persists.',
      });
    }

    const payload = {
      status: isReady ? 'ready' : 'unready',
      checks: {
        database: dbOk ? 'healthy' : 'unhealthy',
        chatsCount,
        transport: {
          mode: transportMode,
          state: state.state,
          ready: channelReady,
          mute: {
            mute: evaluation.mute,
            capability: evaluation.capability,
            episodeAgeMs: evaluation.episodeAgeMs,
            unackedCount: evaluation.unackedCount,
            transportFailureCount: evaluation.transportFailureCount,
            lastConfirmationAt: evaluation.lastConfirmationAt,
            recycleAttemptsInWindow,
            alertActive,
          },
          stuckConnecting: stuck.stuck,
          // #494: proxy state is public readiness signal; the endpoint
          // (host:port) is operator information gated like schema detail.
          proxy: {
            configured: egressProxy.configured,
            state: egressProxy.state,
            ...(egressProxy.scheme ? { scheme: egressProxy.scheme } : {}),
            ...(egressProxy.endpoint && isVerifiedDashboardOwner(c) ? { endpoint: egressProxy.endpoint } : {}),
            ...(egressProxy.lastCheckedAt ? { lastCheckedAt: egressProxy.lastCheckedAt } : {}),
          },
        },
        ledger: ledger ?? { oldestUncertainAgeMs: 0, oldestPendingInboundAgeMs: 0, pendingInboundCount: 0 },
        ...(transportMode === 'meta-cloud' ? {
          metaPhoneHealth: {
            state: metaHealthCache ? (metaHealthCache.ok ? (Date.now() - metaHealthCache.atMs < META_HEALTH_TTL_MS ? 'fresh' : 'stale') : 'unavailable') : 'pending',
            ...(lastGoodMetaHealth ? { qualityRating: lastGoodMetaHealth.qualityRating } : {}),
            ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
          }
        } : {})
      },
      failures,
      timestamp: now
    };

    return c.json(payload, isReady ? 200 : 503);
  };
  app.get('/readyz', handleReadiness);
  app.get('/api/readyz', handleReadiness);

  // #413: Meta phone health is an operator signal with explicit freshness.
  // A background poller keeps it current without depending on status polls;
  // every refresh is diffed against the last good observation so quality or
  // tier degradation surfaces as a transition (log + hook + status payload)
  // instead of silently flipping. Stale, pending and unavailable are named
  // states — never presented as healthy. Status never blocks on Graph:
  // serve the cache while a refresh runs and cap the first-ever wait.
  const META_HEALTH_TTL_MS = 60_000;
  let metaHealthCache: { atMs: number; payload: Record<string, unknown>; ok: boolean } | undefined;
  let metaHealthInFlight: Promise<Record<string, unknown>> | undefined;
  let lastGoodMetaHealth: MetaPhoneHealth | undefined;
  let lastMetaHealthTransition: { atMs: number; kinds: string[]; severity: string; summary: string } | undefined;
  const recordMetaHealthTransitions = (next: MetaPhoneHealth | 'unavailable'): void => {
    const transitions = diffPhoneHealth(lastGoodMetaHealth, next);
    if (next !== 'unavailable') lastGoodMetaHealth = next;
    if (!transitions.length) return;
    const atMs = Date.now();
    const severity = transitions.some((t) => t.severity === 'critical') ? 'critical'
      : transitions.some((t) => t.severity === 'warn') ? 'warn' : 'info';
    lastMetaHealthTransition = {
      atMs,
      kinds: transitions.map((t) => t.kind),
      severity,
      summary: transitions.map((t) => t.summary).join(' ')
    };
    logEvent(severity === 'info' ? 'info' : 'warn', 'meta_phone_health_transition', {
      kinds: lastMetaHealthTransition.kinds.join(','),
      severity,
      quality: next === 'unavailable' ? 'unavailable' : next.qualityRating
    });
    try {
      deps.onMetaPhoneHealthTransition?.({ transitions, health: next, atMs });
    } catch {
      // A broken operator hook must not break health reporting.
    }
  };
  const refreshMetaHealth = (): Promise<Record<string, unknown>> => {
    metaHealthInFlight ??= (async (): Promise<Record<string, unknown>> => {
      const atMs = Date.now();
      let payload: Record<string, unknown>;
      let ok = false;
      try {
        const health = await deps.metaPhoneHealth?.();
        if (!health) throw new Error('Meta phone health probe is not configured');
        recordMetaHealthTransitions(health);
        ok = true;
        payload = {
          ...health,
          state: 'fresh',
          stale: false,
          fetchedAtMs: atMs,
          ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
        };
      } catch (err) {
        recordMetaHealthTransitions('unavailable');
        const explanation = err instanceof MetaCloudTransportError ? err.metaError : undefined;
        payload = explanation
          ? {
            unavailable: true,
            state: 'unavailable',
            stale: false,
            fetchedAtMs: atMs,
            classification: explanation.classification,
            summary: explanation.summary,
            nextAction: explanation.nextAction,
            ...(explanation.code !== undefined ? { code: explanation.code } : {}),
            ...(explanation.subcode !== undefined ? { subcode: explanation.subcode } : {}),
            ...(explanation.fbtraceId ? { fbtraceId: explanation.fbtraceId } : {}),
            ...(explanation.details ? { details: explanation.details } : {}),
            ...(lastGoodMetaHealth ? {
              lastKnown: {
                qualityRating: lastGoodMetaHealth.qualityRating,
                messagingLimit: lastGoodMetaHealth.messagingLimit
              }
            } : {}),
            ...(lastMetaHealthTransition ? { lastTransition: lastMetaHealthTransition } : {})
          }
          : {
            unavailable: true, state: 'unavailable', stale: false, fetchedAtMs: atMs,
            classification: 'meta_side', nextAction: 'contact_meta_support',
            summary: 'Meta phone health lookup failed.'
          };
      }
      metaHealthCache = { atMs, payload, ok };
      return payload;
    })().finally(() => { metaHealthInFlight = undefined; });
    return metaHealthInFlight;
  };
  const metaHealthPayload = async (): Promise<unknown> => {
    if (deps.transportMode !== 'meta-cloud' || !deps.metaPhoneHealth) return undefined;
    if (metaHealthCache && Date.now() - metaHealthCache.atMs < META_HEALTH_TTL_MS) return metaHealthCache.payload;
    const refresh = refreshMetaHealth();
    if (metaHealthCache) {
      // Serving past the TTL while a refresh runs: say so, and say how old it is.
      return {
        ...metaHealthCache.payload,
        stale: true,
        ...(metaHealthCache.ok ? { state: 'stale' } : {})
      };
    }
    return Promise.race([
      refresh,
      new Promise((resolve) => setTimeout(() => resolve({
        unavailable: true, state: 'pending', stale: true,
        classification: 'meta_side', nextAction: 'wait_and_retry',
        summary: 'Meta phone health lookup is still in progress.'
      }), 2_500))
    ]);
  };
  if (deps.transportMode === 'meta-cloud' && deps.metaPhoneHealth) {
    // No fetch at construction: the first observation comes from the first
    // status/readiness poll or the first interval tick, so embedding the API
    // (tests, tooling) never touches the network by itself.
    const pollMs = deps.metaPhoneHealthPollMs ?? 5 * 60_000;
    const poller = setInterval(() => { void refreshMetaHealth(); }, pollMs);
    (poller as { unref?: () => void }).unref?.();
  }

  // #719: on Meta Cloud the number health is the Meta number's: its recorded sends beside the
  // messaging tier Meta reports. The tier comes from the cached phone health; a failed or pending
  // lookup is reported as unavailable, never as a tier.
  const metaTierInput = (): OutboundMetaTierInput => {
    if (deps.metaPhoneHealth && (!metaHealthCache || Date.now() - metaHealthCache.atMs >= META_HEALTH_TTL_MS)) {
      void refreshMetaHealth();
    }
    if (!metaHealthCache?.ok || !lastGoodMetaHealth) return { state: 'unavailable', limit: null };
    return { state: lastGoodMetaHealth.messagingLimitState, limit: lastGoodMetaHealth.messagingLimit };
  };
  return { metaHealthPayload, transportHealthFacts, metaTierInput };
}
