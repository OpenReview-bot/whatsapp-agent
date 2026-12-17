/**
 * #307 (WA-RSCH-20): the facts behind a status answer, computed from the store, never from the model.
 *
 * The CEO asks "did Sara reply?". Before #307 the answer was free text the model wrote over the last
 * messages of every thread, so it could invent a time, or claim an employee had not replied when a
 * reply was right there in the context. Here every thread becomes a fact block the answer must be
 * built from: the last inbound reply with its wall-clock time, the time the task went out, the agreed
 * ETA against an injected clock, and the blocker the employee reported. When a field is empty the
 * block says so instead of leaving a gap for the model to fill.
 *
 * The guard below is deliberately narrow: it only rejects clock times and durations the facts do not
 * support, because those are the claims that make the CEO act ("she said 14:20", "two hours ago").
 */
import type { ExecutiveMessages } from './message-templates';
import type { FollowUpThreadState } from './ceo-settings';
import { zonedSlot } from '../../../domain/zoned-time';

export interface StatusFactSource {
  label: string;
  taskSummary: string;
  state: FollowUpThreadState;
  createdAt: number;
  lastEmployeeReplyAt: number | null;
  etaAt: number | null;
  blockerReason: string | null;
}

export interface StatusFact {
  label: string;
  task: string;
  state: FollowUpThreadState;
  /** One English line for the prompt: what the store holds about this thread, gaps named. */
  promptLine: string;
  /** The answer to fall back to when the model's phrasing claims something the facts do not support. */
  fallback: string;
  clocks: readonly string[];
  durations: readonly string[];
}

function clock(ms: number, zone: string | null | undefined): string {
  return zonedSlot(ms, zone).hhmm;
}

function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * The facts for every tracked thread, in the order given, with the wall-clock times the CEO will read.
 * `nowMs` is injected so the same store state always produces the same answer.
 */
export function buildStatusFacts(
  threads: readonly StatusFactSource[],
  nowMs: number,
  zone: string | null | undefined,
  messages: ExecutiveMessages
): StatusFact[] {
  return threads.map((thread) => {
    const sentAt = clock(thread.createdAt, zone);
    const replyAt = thread.lastEmployeeReplyAt === null ? null : clock(thread.lastEmployeeReplyAt, zone);
    const replyAge = thread.lastEmployeeReplyAt === null ? null : span(nowMs - thread.lastEmployeeReplyAt);
    const etaClock = thread.etaAt === null ? null : clock(thread.etaAt, zone);
    const etaDistance = thread.etaAt === null ? null : span(Math.abs(nowMs - thread.etaAt));
    const eta = thread.etaAt === null
      ? 'none agreed'
      : thread.etaAt < nowMs
        ? `${etaClock} (passed ${etaDistance} ago)`
        : `${etaClock} (in ${etaDistance})`;
    const promptLine = [
      `- Employee: ${thread.label}`,
      `Task: ${thread.taskSummary}`,
      `State: ${thread.state}`,
      `Task sent: ${sentAt}`,
      replyAt === null ? `Last inbound reply: none (no reply since ${sentAt})` : `Last inbound reply: ${replyAt} (${replyAge} ago)`,
      `Agreed ETA: ${eta}`,
      `Blocker reported: ${thread.blockerReason ?? 'none'}`
    ].join(' | ');
    return {
      label: thread.label,
      task: thread.taskSummary,
      state: thread.state,
      promptLine,
      clocks: [sentAt, ...(replyAt ? [replyAt] : []), ...(etaClock ? [etaClock] : [])],
      durations: [...(replyAge ? [replyAge] : []), ...(etaDistance ? [etaDistance] : [])],
      fallback: messages.statusLine({
        label: thread.label,
        task: thread.taskSummary,
        sentAt,
        lastReplyAt: replyAt,
        blocker: thread.blockerReason
      })
    };
  });
}

/** The prompt block the phrasing model reads, and the only basis it may draw on. */
export function renderStatusFacts(facts: readonly StatusFact[]): string {
  if (facts.length === 0) return 'No tracked follow-up threads: the store holds nothing about any employee.';
  return facts.map((fact) => fact.promptLine).join('\n');
}

/** The answer used when the model's phrasing goes beyond the facts: what the store holds, nothing else. */
export function fallbackStatusAnswer(facts: readonly StatusFact[]): string {
  if (facts.length === 0) return 'No tracked follow-up threads: the store holds nothing about any employee.';
  return facts.map((fact) => fact.fallback).join('\n\n');
}

const ARABIC_INDIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

function normalizeDigits(text: string): string {
  return text.replace(ARABIC_INDIC_DIGITS, (digit) => {
    const code = digit.charCodeAt(0);
    const zero = code >= 0x06F0 ? 0x06F0 : 0x0660;
    return String(code - zero);
  });
}

const CLOCK_CLAIM = /\b\d{1,2}:\d{2}\b/g;
const DURATION_CLAIM = /\b(\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|days?|d|weeks?|w|دقيقة|دقائق|ساعة|ساعات|يوم|أيام|أسبوع|أسابيع)(?![\p{L}\p{N}])/giu;

function durationKey(amount: string, unit: string): string {
  if (/^(?:hours?|hrs?|h|ساعة|ساعات)$/i.test(unit)) return `${amount}h`;
  if (/^(?:minutes?|mins?|m|دقيقة|دقائق)$/i.test(unit)) return `${amount}m`;
  if (/^(?:days?|d|يوم|أيام)$/i.test(unit)) return `${amount}d`;
  return `${amount}w`;
}

/** Only structured clock/duration values qualify, not digits in names, phone numbers or quoted messages. */
export function ungroundedTimeClaims(answer: string, facts: readonly StatusFact[]): string[] {
  const normalizedAnswer = normalizeDigits(answer);
  const allowedClocks = new Set(facts.flatMap(fact => fact.clocks));
  const allowedDurations = new Set(facts.flatMap(fact => fact.durations));
  const unsupported = new Set<string>();
  for (const claim of normalizedAnswer.match(CLOCK_CLAIM) ?? []) {
    if (!allowedClocks.has(claim.padStart(5, '0'))) unsupported.add(claim);
  }
  for (const match of normalizedAnswer.matchAll(DURATION_CLAIM)) {
    const [claim, amount, unit] = match;
    if (amount && unit && !allowedDurations.has(durationKey(amount, unit))) unsupported.add(claim);
  }
  return [...unsupported];
}
