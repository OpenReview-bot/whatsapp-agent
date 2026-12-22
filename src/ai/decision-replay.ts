/**
 * #214 slice 2: fenced dry-run replay over captured decision envelopes.
 *
 * A replay never sends and never writes. It reads one envelope, proves the original is unchanged
 * (its content hash), checks the stored input still matches the hash taken at decision time, and
 * reports which evidence is missing. Effects are reported as "would have" records only.
 *
 * Decision recorded on #214 (option A):
 * - Candidate configs are versioned; a replay names exactly which candidate it ran.
 * - Model re-runs are off by default. Without one, the replay compares the candidate's versions
 *   with the original's and reports the original's would-have effects. With one, the re-run gets
 *   only fenced ports: every call through them is recorded and never reaches the real service.
 * - Completeness fails closed: any gap marks the replay incomplete, and an incomplete envelope is
 *   never re-run.
 */
import { createHash } from 'node:crypto';
import type { AgentDecision } from '../domain/types';
import {
  envelopeCompleteness,
  verifyEnvelope,
  type DecisionEnvelope,
  type EnvelopeGap,
  type EnvelopeVerdict,
} from './decision-envelope';

export interface CandidateConfig {
  /** Stable name of the candidate, such as `prompt-v14-rules-tightened`. */
  id: string;
  version: number;
  /** Model the candidate would route to; omitted means the original's. */
  model?: string;
  /** Rule ids the candidate would inject; omitted means the original's. */
  rules?: string[];
  /** Prompt stamp hash of the candidate's prompt layers; omitted means the original's. */
  promptStampHash?: string;
}

export type WouldHaveEffect =
  | { kind: 'send_reply'; replyHash: string; replyLength: number; interactive: boolean }
  | { kind: 'call_tool'; name: string; decision: string }
  | { kind: 'booking'; booking: string }
  | { kind: 'fenced_call'; port: string; method: string };

export type ReplayGap = EnvelopeGap | 'input_missing' | 'input_changed';

export interface ConfigDelta {
  model: { original: string | null; candidate: string | null } | null;
  rules: { added: string[]; removed: string[] } | null;
  promptStamp: { original: string | null; candidate: string | null } | null;
}

export interface ReplayReport {
  envelopeId: string;
  candidate: Pick<CandidateConfig, 'id' | 'version'>;
  /** False when the stored envelope no longer hashes to its recorded content. */
  originalIntact: boolean;
  status: 'complete' | 'incomplete' | 'tampered';
  missing: ReplayGap[];
  configDelta: ConfigDelta;
  originalEffects: WouldHaveEffect[];
  /** Present only when a model re-run was allowed and ran. */
  rerun?: {
    effects: WouldHaveEffect[];
    verdictChanged: boolean;
    changes: Array<'action' | 'intent' | 'reply'>;
  };
  /** Always zero: the replay itself wrote and sent nothing. */
  realEffects: 0;
}

export interface ReplayFence {
  readonly calls: ReadonlyArray<{ port: string; method: string }>;
  /** Wraps a port so that no method reaches it; each call is recorded and resolves to undefined. */
  guard<T extends object>(port: T, name: string): T;
}

export function createReplayFence(): ReplayFence {
  const calls: Array<{ port: string; method: string }> = [];
  return {
    calls,
    guard<T extends object>(port: T, name: string): T {
      return new Proxy(port, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== 'function') return value;
          const method = String(property);
          return (..._args: unknown[]) => {
            calls.push({ port: name, method });
            return Promise.resolve(undefined);
          };
        },
        set() {
          calls.push({ port: name, method: 'set' });
          return true;
        },
      });
    },
  };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function effectsOfVerdict(verdict: EnvelopeVerdict, tools: DecisionEnvelope['evidence']['tools']): WouldHaveEffect[] {
  const effects: WouldHaveEffect[] = [];
  for (const tool of tools) effects.push({ kind: 'call_tool', name: tool.name, decision: tool.decision });
  if (verdict.replyHash !== null) {
    effects.push({ kind: 'send_reply', replyHash: verdict.replyHash, replyLength: verdict.replyLength, interactive: verdict.interactive });
  }
  if (verdict.booking !== null) effects.push({ kind: 'booking', booking: verdict.booking });
  return effects;
}

function effectsOfDecision(decision: AgentDecision): { verdict: EnvelopeVerdict; effects: WouldHaveEffect[] } {
  const reply = decision.replyText ?? '';
  const verdict: EnvelopeVerdict = {
    action: decision.action,
    intent: decision.intent,
    confidence: decision.confidence,
    replyHash: reply ? sha256(reply) : null,
    replyLength: reply.length,
    interactive: decision.interactive !== undefined,
    booking: decision.booking?.kind ?? null,
  };
  const tools = (decision.externalToolCalls ?? []).map((call) => ({ name: call.namespacedName, risk: call.risk, decision: call.decision, ok: call.ok ?? null }));
  return { verdict, effects: effectsOfVerdict(verdict, tools) };
}

function configDelta(envelope: DecisionEnvelope, candidate: CandidateConfig): ConfigDelta {
  const originalModel = envelope.evidence.model?.selectedModel ?? null;
  const originalStamp = envelope.evidence.promptStamp?.hash ?? null;
  const originalRules = new Set(envelope.evidence.rulesInjected);
  const candidateRules = candidate.rules === undefined ? undefined : new Set(candidate.rules);
  const added = candidateRules ? [...candidateRules].filter((rule) => !originalRules.has(rule)).toSorted() : [];
  const removed = candidateRules ? [...originalRules].filter((rule) => !candidateRules.has(rule)).toSorted() : [];
  return {
    model: candidate.model !== undefined && candidate.model !== originalModel ? { original: originalModel, candidate: candidate.model } : null,
    rules: added.length > 0 || removed.length > 0 ? { added, removed } : null,
    promptStamp: candidate.promptStampHash !== undefined && candidate.promptStampHash !== originalStamp
      ? { original: originalStamp, candidate: candidate.promptStampHash } : null,
  };
}

/** Reads a candidate from untrusted input; undefined when any field is the wrong shape. */
export function parseReplayCandidate(value: unknown): CandidateConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const id: unknown = Reflect.get(value, 'id');
  const version: unknown = Reflect.get(value, 'version');
  const model: unknown = Reflect.get(value, 'model');
  const rules: unknown = Reflect.get(value, 'rules');
  const promptStampHash: unknown = Reflect.get(value, 'promptStampHash');
  if (typeof id !== 'string' || typeof version !== 'number') return undefined;
  if (model !== undefined && (typeof model !== 'string' || model.length > 200)) return undefined;
  if (promptStampHash !== undefined && (typeof promptStampHash !== 'string' || promptStampHash.length > 200)) return undefined;
  if (rules !== undefined && (!Array.isArray(rules) || rules.length > 500 || !rules.every((rule) => typeof rule === 'string' && rule.length <= 200))) return undefined;
  const candidate: CandidateConfig = {
    id, version,
    ...(typeof model === 'string' ? { model } : {}),
    ...(Array.isArray(rules) ? { rules: rules.filter((rule): rule is string => typeof rule === 'string') } : {}),
    ...(typeof promptStampHash === 'string' ? { promptStampHash } : {}),
  };
  return validCandidate(candidate) ? candidate : undefined;
}

function validCandidate(candidate: CandidateConfig): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(candidate.id) && Number.isSafeInteger(candidate.version) && candidate.version >= 1;
}

export interface ReplayContext {
  envelope: DecisionEnvelope;
  candidate: CandidateConfig;
  /** The stored input text, read through the store's own redaction. */
  inputText: string;
  fence: ReplayFence;
}

export interface ReplayOptions {
  candidate: CandidateConfig;
  /** Reads the stored inbound text for the envelope's input reference; undefined when it is gone. */
  readInput: (chatId: string, messageId: string) => string | undefined;
  /** Off by default. A re-run receives only fenced ports and must return the candidate's decision. */
  allowModelRerun?: boolean;
  rerun?: (context: ReplayContext) => Promise<AgentDecision>;
}

/** Replays one envelope as a dry run. Reads only; every effect is a would-have record. */
export async function replayEnvelope(envelope: DecisionEnvelope, options: ReplayOptions): Promise<ReplayReport> {
  if (!validCandidate(options.candidate)) throw new Error('Replay candidate needs an id and a positive integer version');
  const candidate = { id: options.candidate.id, version: options.candidate.version };
  const originalIntact = verifyEnvelope(envelope);
  const originalEffects = effectsOfVerdict(envelope.verdict, envelope.evidence.tools);
  const delta = configDelta(envelope, options.candidate);
  if (!originalIntact) {
    return { envelopeId: envelope.id, candidate, originalIntact, status: 'tampered', missing: [], configDelta: delta, originalEffects, realEffects: 0 };
  }
  const missing: ReplayGap[] = [...envelopeCompleteness(envelope).missing];
  const inputText = envelope.evidence.inputHash === null ? undefined : options.readInput(envelope.chatId, envelope.evidence.inputMessageId);
  if (envelope.evidence.inputHash !== null) {
    if (inputText === undefined) missing.push('input_missing');
    else if (sha256(inputText) !== envelope.evidence.inputHash) missing.push('input_changed');
  }
  const status = missing.length === 0 ? 'complete' : 'incomplete';
  const report: ReplayReport = { envelopeId: envelope.id, candidate, originalIntact, status, missing, configDelta: delta, originalEffects, realEffects: 0 };
  if (options.allowModelRerun !== true || !options.rerun || status !== 'complete' || inputText === undefined) return report;
  const fence = createReplayFence();
  const decision = await options.rerun({ envelope, candidate: options.candidate, inputText, fence });
  const replayed = effectsOfDecision(decision);
  const changes: Array<'action' | 'intent' | 'reply'> = [];
  if (replayed.verdict.action !== envelope.verdict.action) changes.push('action');
  if (replayed.verdict.intent !== envelope.verdict.intent) changes.push('intent');
  if (replayed.verdict.replyHash !== envelope.verdict.replyHash) changes.push('reply');
  report.rerun = {
    effects: [...replayed.effects, ...fence.calls.map((call) => ({ kind: 'fenced_call' as const, port: call.port, method: call.method }))],
    verdictChanged: changes.length > 0,
    changes,
  };
  return report;
}
