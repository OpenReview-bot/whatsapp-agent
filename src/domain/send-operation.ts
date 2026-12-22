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
}

export interface SendOperationSource {
  getIntent(id: string): SendIntent | undefined;
  getAttempts(id: string): SendAttempt[];
  getEvents(id: string): SendEvent[];
}

/** Team intents belong to the Team Coordinator's own authority and are not exposed here. */
export function sendOperationView(source: SendOperationSource, id: string): SendOperationView | undefined {
  const intent = source.getIntent(id);
  if (!intent || intent.sourceKind === 'team') return undefined;
  const attempts = source.getAttempts(id);
  const last = attempts.at(-1);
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
    events: source.getEvents(id).slice(-RECENT_EVENTS).map((event) => {
      const entry: SendOperationView['events'][number] = { toState: event.toState, reason: event.reason, createdAt: event.createdAt };
      if (event.fromState) entry.fromState = event.fromState;
      return entry;
    }),
  };
}
