/**
 * #209 / AC-14: a durable handle a client can poll after it disconnects.
 * The view is payload-free (no message text, media or template values) and
 * reads only ledger rows, so it never depends on the transport being up.
 */
import type { SendAttempt, SendEvent, SendIntent, SendIntentState } from './send-ledger';

const TERMINAL_STATES: ReadonlySet<SendIntentState> = new Set<SendIntentState>(['accepted', 'delivered', 'read', 'failed', 'superseded']);
const RECENT_EVENTS = 20;

export interface SendOperationView {
  id: string;
  kind: 'send_intent';
  state: SendIntentState;
  terminal: boolean;
  /** Only a queued operation can be cancelled; once a send claims it, it runs to an outcome. */
  cancellable: boolean;
  actionKind: SendIntent['actionKind'];
  sourceKind: SendIntent['sourceKind'];
  chatId: string;
  nativeMessageId?: string;
  attemptCount: number;
  nextAttemptAt: number;
  createdAt: number;
  updatedAt: number;
  payloadRedacted: boolean;
  lastAttempt?: Pick<SendAttempt, 'outcome' | 'startedAt' | 'finishedAt' | 'failureCode'>;
  events: Array<Pick<SendEvent, 'fromState' | 'toState' | 'reason' | 'createdAt'>>;
  /**
   * #211: why the operation is waiting or stopped, from the ledger's own
   * record. `held` is a queued operation parked by a gate (quiet hours,
   * consent the store could not answer, the outbound budget) until `until`;
   * `stopped` is a failed or withdrawn one with its typed reason.
   */
  verdict?: { kind: 'held'; reason: string; until: number } | { kind: 'stopped'; reason: string };
}

export interface SendOperationSource {
  getIntent(id: string): SendIntent | undefined;
  getAttempts(id: string): SendAttempt[];
  getEvents(id: string): SendEvent[];
}

/** Team intents belong to the Team Coordinator's own authority and are not exposed here. */
export function sendOperationView(source: SendOperationSource, id: string, now = Date.now()): SendOperationView | undefined {
  const intent = source.getIntent(id);
  if (!intent || intent.sourceKind === 'team') return undefined;
  const attempts = source.getAttempts(id);
  const last = attempts.at(-1);
  const allEvents = source.getEvents(id);
  const verdict = operationVerdict(intent, allEvents, now);
  return {
    id: intent.id,
    kind: 'send_intent',
    state: intent.state,
    terminal: TERMINAL_STATES.has(intent.state),
    cancellable: intent.state === 'queued',
    actionKind: intent.actionKind,
    sourceKind: intent.sourceKind,
    chatId: intent.chatId,
    ...(intent.nativeMessageId ? { nativeMessageId: intent.nativeMessageId } : {}),
    attemptCount: intent.attemptCount,
    nextAttemptAt: intent.nextAttemptAt,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    payloadRedacted: intent.payloadRedactedAt !== undefined,
    ...(last ? {
      lastAttempt: {
        outcome: last.outcome,
        startedAt: last.startedAt,
        ...(last.finishedAt === undefined ? {} : { finishedAt: last.finishedAt }),
        ...(last.failureCode ? { failureCode: last.failureCode } : {}),
      },
    } : {}),
    ...(verdict ? { verdict } : {}),
    events: allEvents.slice(-RECENT_EVENTS).map((event) => {
      const entry: SendOperationView['events'][number] = { toState: event.toState, reason: event.reason, createdAt: event.createdAt };
      if (event.fromState) entry.fromState = event.fromState;
      return entry;
    }),
  };
}

function operationVerdict(intent: SendIntent, events: readonly SendEvent[], now: number): SendOperationView['verdict'] {
  const latest = events.at(-1);
  if (!latest) return undefined;
  if (intent.state === 'queued' && latest.toState === 'queued' && latest.fromState === 'queued' && intent.nextAttemptAt > now) {
    return { kind: 'held', reason: latest.reason, until: intent.nextAttemptAt };
  }
  if ((intent.state === 'failed' || intent.state === 'superseded') && latest.toState === intent.state) {
    return { kind: 'stopped', reason: latest.reason };
  }
  return undefined;
}
