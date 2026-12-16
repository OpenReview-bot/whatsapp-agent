/**
 * #451: silent-dead session detection, as pure functions.
 *
 * A WhatsApp socket can stay `connected` while message flow silently stalls
 * (the FL-057 class): reconnect logic is disconnect-driven, so nothing ever
 * notices. This module decides, from transport facts alone, whether the
 * session is mute — connected but no longer moving messages — and whether a
 * bounded socket recycle may run. It performs no I/O; the watchdog
 * (mute-watchdog.ts) supplies durable facts and acts on the verdict.
 *
 * Episode semantics (from DeskcommCRM's `sinal-do-envio-sem-ack.ts`): mute
 * evidence only counts inside one episode. An episode starts at the last
 * confirmation — an inbound message, a delivery receipt, or the connection
 * opening — and any confirmation closes it. A send that reached the server
 * (ack level >= 1) never counts: a recipient whose phone is off produces
 * exactly that shape, and it is not a dead socket. Only sends stuck below
 * server acknowledgement, past the ack deadline, count.
 */

export const MUTE_WINDOW_MS = 60 * 60_000;
export const MUTE_ACK_DEADLINE_MS = 10 * 60_000;
export const MUTE_MIN_UNACKED = 2;
export const MUTE_MIN_TRANSPORT_FAILURES = 2;
/** Shared by the watchdog and readiness: connecting longer than this is stuck. */
export const STUCK_CONNECTING_MS = 5 * 60_000;
export const RECYCLE_MAX_PER_WINDOW = 2;
export const RECYCLE_WINDOW_MS = 60 * 60_000;
export const RECYCLE_MIN_GAP_MS = 5 * 60_000;
export const WATCHDOG_SWEEP_MS = 60_000;

/** How far back send evidence is gathered; episodes older than this are not actionable. */
export const MUTE_EVIDENCE_HORIZON_MS = 24 * 60 * 60_000;

/** 0 = never server-acknowledged, 1 = server ack, 2 = delivered, 3 = read. */
export type AckLevel = 0 | 1 | 2 | 3;

export interface MuteSendEvidence {
  sentAt: number;
  ackLevel: AckLevel;
}

export interface MuteFacts {
  now: number;
  mode: 'baileys' | 'meta-cloud';
  /** ConnectionState for Baileys; 'meta-cloud' for the webhook channel. */
  state: string;
  /** When the current connection (or Meta mode) started; the baseline when nothing was ever received. */
  connectedSince: number | null;
  lastInboundAt: number | null;
  lastReceiptAt: number | null;
  sends: readonly MuteSendEvidence[];
  /** Meta only: send failures classified as transport/meta-side. */
  transportFailures: readonly { failedAt: number }[];
}

export type MuteReason =
  | 'mute'
  | 'confirmed-recently'
  | 'insufficient-traffic'
  | 'not-connected'
  | 'no-baseline';

export interface MuteEvaluation {
  mute: boolean;
  capability: 'ack' | 'webhook-silence' | 'none';
  reason: MuteReason;
  /** Start of the current silence episode (last confirmation), when known. */
  episodeStartedAt: number | null;
  episodeAgeMs: number;
  lastConfirmationAt: number | null;
  unackedCount: number;
  transportFailureCount: number;
}

function lastConfirmation(facts: MuteFacts): number | null {
  const candidates = [facts.lastInboundAt, facts.lastReceiptAt, facts.connectedSince]
    .filter((value): value is number => value !== null);
  return candidates.length ? Math.max(...candidates) : null;
}

export function evaluateMuteSignal(facts: MuteFacts): MuteEvaluation {
  const confirmation = lastConfirmation(facts);
  const base: MuteEvaluation = {
    mute: false,
    capability: facts.mode === 'baileys' ? 'ack' : 'webhook-silence',
    reason: 'insufficient-traffic',
    episodeStartedAt: confirmation,
    episodeAgeMs: confirmation === null ? 0 : Math.max(0, facts.now - confirmation),
    lastConfirmationAt: confirmation,
    unackedCount: 0,
    transportFailureCount: 0,
  };

  if (facts.mode === 'baileys' && facts.state !== 'connected') {
    return { ...base, capability: 'none', reason: 'not-connected' };
  }
  if (confirmation === null) {
    return { ...base, reason: 'no-baseline' };
  }

  const silenceMs = facts.now - confirmation;

  if (facts.mode === 'baileys') {
    const counted = facts.sends.filter((send) =>
      send.ackLevel === 0 &&
      send.sentAt > confirmation &&
      facts.now - send.sentAt >= MUTE_ACK_DEADLINE_MS);
    base.unackedCount = counted.length;
    if (counted.length < MUTE_MIN_UNACKED) return base;
  } else {
    const counted = facts.transportFailures.filter((failure) => failure.failedAt > confirmation);
    base.transportFailureCount = counted.length;
    if (counted.length < MUTE_MIN_TRANSPORT_FAILURES) return base;
  }

  if (silenceMs < MUTE_WINDOW_MS) {
    return { ...base, reason: 'confirmed-recently' };
  }
  return { ...base, mute: true, reason: 'mute' };
}

export interface StuckConnectingEvaluation {
  stuck: boolean;
  ageMs: number;
}

export function evaluateStuckConnecting(facts: {
  now: number;
  state: string;
  stateChangedAt: number;
}): StuckConnectingEvaluation {
  const ageMs = Math.max(0, facts.now - facts.stateChangedAt);
  return { stuck: facts.state === 'connecting' && ageMs > STUCK_CONNECTING_MS, ageMs };
}

export type RecyclePlanReason = 'ok' | 'state-excluded' | 'cap-exhausted' | 'too-soon';

export interface RecyclePlan {
  allowed: boolean;
  reason: RecyclePlanReason;
  attemptsInWindow: number;
  nextAllowedAt: number | null;
}

/**
 * Bounded auto-restart planning (DeskcommCRM `sessao-travada.ts`): at most
 * RECYCLE_MAX_PER_WINDOW recycles per rolling window, at least
 * RECYCLE_MIN_GAP_MS apart, and never for states that need a human (QR
 * pairing, terminal failure, explicit disconnect). `attempts` are the
 * durable recycle timestamps, so the cap survives restarts.
 */
export function planRecycle(facts: {
  now: number;
  state: string;
  stuckConnecting?: boolean;
  attempts: readonly number[];
}): RecyclePlan {
  const inWindow = facts.attempts.filter((at) => at > facts.now - RECYCLE_WINDOW_MS && at <= facts.now);
  const attemptsInWindow = inWindow.length;
  const eligible = facts.state === 'connected' ||
    (facts.state === 'connecting' && facts.stuckConnecting === true);
  if (!eligible) {
    return { allowed: false, reason: 'state-excluded', attemptsInWindow, nextAllowedAt: null };
  }
  const lastAttempt = inWindow.length ? Math.max(...inWindow) : null;
  if (lastAttempt !== null && facts.now - lastAttempt < RECYCLE_MIN_GAP_MS) {
    return { allowed: false, reason: 'too-soon', attemptsInWindow, nextAllowedAt: lastAttempt + RECYCLE_MIN_GAP_MS };
  }
  if (attemptsInWindow >= RECYCLE_MAX_PER_WINDOW) {
    const oldest = Math.min(...inWindow);
    return { allowed: false, reason: 'cap-exhausted', attemptsInWindow, nextAllowedAt: oldest + RECYCLE_WINDOW_MS };
  }
  return { allowed: true, reason: 'ok', attemptsInWindow, nextAllowedAt: null };
}

/**
 * Whether a recorded send failure is transport-class evidence for the Meta
 * mute variant. Meta failures are recorded as `meta_<classification>_<code>`
 * (see meta-error.ts): `retryable` and `meta_side` implicate the transport
 * path, while `fix_config` and `recipient` do not — a bad token or an
 * unreachable customer must never read as a dead channel. Generic transport
 * timeouts recorded by the Baileys path count too.
 */
export function isTransportClassFailureCode(code: string | undefined): boolean {
  if (!code) return false;
  if (code.startsWith('meta_retryable') || code.startsWith('meta_meta_side')) return true;
  return code === 'transport_timeout' || code === 'transport_uncertain' || code === 'ambiguous_failure';
}
