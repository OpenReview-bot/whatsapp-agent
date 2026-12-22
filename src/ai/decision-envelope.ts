/**
 * #214 slice 1: the versioned decision envelope, captured when a decision is made.
 *
 * Replay can only cover decisions whose evidence was kept at the time, so capture starts before the
 * replay engine exists. An envelope is insert-only: there is no update or delete path besides the
 * data-subject erasure that removes a contact's rows. Each row carries a SHA-256 of its own canonical
 * content, so a replay can prove the original was not changed.
 *
 * Permitted evidence (decision recorded on #214, option A):
 * - The customer's words are never copied. The envelope keeps a hash of the input and a reference to
 *   the stored message, so a replay reads the message through the same redaction the store applies.
 * - Versions that shaped the decision: prompt stamp layers, routed model and tier, rule ids injected.
 * - Tool calls by name, risk, decision and outcome only. Arguments and error text are left out,
 *   since either can carry customer data or credentials.
 * - The verdict: action, intent, confidence, and a hash and length of the reply, never its text.
 */
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../integrations/manifest';
import { runMigrations } from '../persistence/sqlite/migrations';
import { isRecord } from '../domain/sqlite-values';
import type { AgentDecision, ChatMessage } from '../domain/types';

export const DECISION_ENVELOPE_VERSION = 1;

export type DecisionKind = 'moderator' | 'turn';

/**
 * #214 slice 3: which lane of the turn coordinator produced the turn's final verdict. A moderator
 * turn also writes its own `moderator` envelope; the `turn` envelope records what the turn finally
 * did, including lanes that never reach the moderator and stand-downs that override it.
 */
export type TurnLane =
  | 'moderator' | 'moderator_selection' | 'ceo_command' | 'reply_cap' | 'automation_standdown'
  | 'planner' | 'planner_failed' | 'sales' | 'operator' | 'operator_held'
  | 'answered_deleted' | 'timeout' | 'unknown';

export interface EnvelopeEvidence {
  /** Reference to the stored inbound message; the text itself is not copied. */
  inputMessageId: string;
  /** SHA-256 of the inbound text, or null when the message carried no text (media only). */
  inputHash: string | null;
  promptStamp: { hash: string; layers: { layer: string; versionId: string; version: number }[]; degraded?: string[] } | null;
  model: { selectedModel: string; tier: string; bypassed: boolean } | null;
  rulesInjected: string[];
  tools: { name: string; risk: string; decision: string; ok: boolean | null }[];
  grounding: { mode: string; state: string; hits: number; truncated: boolean } | null;
  /** Turn envelopes only: the coordinator lane that produced the verdict. */
  lane?: TurnLane;
}

export interface EnvelopeVerdict {
  action: string;
  intent: string;
  confidence: number;
  replyHash: string | null;
  replyLength: number;
  interactive: boolean;
  booking: string | null;
}

export interface DecisionEnvelope {
  id: string;
  envelopeVersion: number;
  kind: DecisionKind;
  chatId: string;
  evidence: EnvelopeEvidence;
  verdict: EnvelopeVerdict;
  decidedAt: number;
  /** SHA-256 of the canonical envelope without this field. */
  contentHash: string;
}

export type EnvelopeGap = 'input_text' | 'prompt_version' | 'model' | 'tool_outcome';

export interface EnvelopeCompleteness {
  complete: boolean;
  /** Evidence a replay would need and this envelope lacks; a replay with gaps reports `incomplete`. */
  missing: EnvelopeGap[];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Build the envelope for one moderator turn. Pure: no I/O, no clock beyond `decidedAt`. */
export function buildModeratorEnvelope(message: Pick<ChatMessage, 'id' | 'chatId' | 'text'>, decision: AgentDecision, decidedAt: number, id = `denv_${randomUUID()}`): DecisionEnvelope {
  return buildEnvelope('moderator', message, decision, decidedAt, id);
}

/** #214 slice 3: the turn coordinator's final verdict and the lane that produced it. */
export function buildTurnEnvelope(message: Pick<ChatMessage, 'id' | 'chatId' | 'text'>, decision: AgentDecision, lane: TurnLane, decidedAt: number, id = `denv_${randomUUID()}`): DecisionEnvelope {
  return buildEnvelope('turn', message, decision, decidedAt, id, lane);
}

function buildEnvelope(kind: DecisionKind, message: Pick<ChatMessage, 'id' | 'chatId' | 'text'>, decision: AgentDecision, decidedAt: number, id: string, lane?: TurnLane): DecisionEnvelope {
  const text = typeof message.text === 'string' && message.text.length > 0 ? message.text : null;
  const routing = decision.modelRouting;
  const stamp = decision.promptStamp;
  const evidence: EnvelopeEvidence = {
    inputMessageId: message.id,
    inputHash: text === null ? null : sha256(text),
    promptStamp: stamp ? {
      hash: stamp.hash,
      layers: stamp.layers.map((layer) => ({ layer: layer.layer, versionId: layer.versionId, version: layer.version })),
      ...(stamp.degraded?.length ? { degraded: [...stamp.degraded] } : {}),
    } : null,
    model: routing ? { selectedModel: routing.selectedModel, tier: routing.tier, bypassed: routing.bypassed === true } : null,
    rulesInjected: [...(decision.rulesInjected ?? [])],
    tools: (decision.externalToolCalls ?? []).map((call) => ({
      name: call.namespacedName, risk: call.risk, decision: call.decision, ok: call.ok ?? null,
    })),
    grounding: decision.grounding ? { ...decision.grounding } : null,
    ...(lane ? { lane } : {}),
  };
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
  const body = { id, envelopeVersion: DECISION_ENVELOPE_VERSION, kind, chatId: message.chatId, evidence, verdict, decidedAt };
  return { ...body, contentHash: sha256(canonicalJson(body)) };
}

/** What a replay of this envelope would be missing. Fail closed: any gap makes it incomplete. */
export function envelopeCompleteness(envelope: DecisionEnvelope): EnvelopeCompleteness {
  const missing: EnvelopeGap[] = [];
  if (envelope.evidence.inputHash === null) missing.push('input_text');
  if (envelope.evidence.promptStamp === null || envelope.evidence.promptStamp.degraded?.length) missing.push('prompt_version');
  if (envelope.evidence.model === null) missing.push('model');
  if (envelope.evidence.tools.some((tool) => tool.decision === 'execute' && tool.ok === null)) missing.push('tool_outcome');
  return { complete: missing.length === 0, missing };
}

/** True when the stored envelope still hashes to the value written with it. */
export function verifyEnvelope(envelope: DecisionEnvelope): boolean {
  const { contentHash, ...body } = envelope;
  return sha256(canonicalJson(body)) === contentHash;
}

function parseRow(value: unknown): DecisionEnvelope {
  if (!isRecord(value)) throw new TypeError('Invalid decision envelope row');
  const { id, envelope_version: version, kind, chat_id: chatId, evidence_json: evidenceJson, verdict_json: verdictJson, decided_at: decidedAt, content_hash: contentHash } = value;
  if (typeof id !== 'string' || typeof version !== 'number' || (kind !== 'moderator' && kind !== 'turn') || typeof chatId !== 'string' ||
      typeof evidenceJson !== 'string' || typeof verdictJson !== 'string' || typeof decidedAt !== 'number' || typeof contentHash !== 'string') {
    throw new TypeError('Invalid decision envelope row');
  }
  const evidence: unknown = JSON.parse(evidenceJson);
  const verdict: unknown = JSON.parse(verdictJson);
  if (!isEvidence(evidence) || !isVerdict(verdict)) throw new TypeError('Invalid decision envelope payload');
  return { id, envelopeVersion: version, kind, chatId, evidence, verdict, decidedAt, contentHash };
}

function isEvidence(value: unknown): value is EnvelopeEvidence {
  return isRecord(value) && typeof value.inputMessageId === 'string' && Array.isArray(value.rulesInjected) && Array.isArray(value.tools);
}

function isVerdict(value: unknown): value is EnvelopeVerdict {
  return isRecord(value) && typeof value.action === 'string' && typeof value.intent === 'string' && typeof value.confidence === 'number';
}

export class DecisionEnvelopeStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'ai.decision_envelopes', [
      { version: 1, name: 'baseline', up: () => {
        db.run(`
          CREATE TABLE IF NOT EXISTS decision_envelopes (
            id TEXT PRIMARY KEY,
            envelope_version INTEGER NOT NULL,
            kind TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            input_message_id TEXT NOT NULL,
            evidence_json TEXT NOT NULL,
            verdict_json TEXT NOT NULL,
            decided_at INTEGER NOT NULL,
            content_hash TEXT NOT NULL
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_decision_envelopes_chat ON decision_envelopes(chat_id, decided_at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_decision_envelopes_input ON decision_envelopes(chat_id, input_message_id)');
      } },
    ]);
  }

  /** Insert-only. A second envelope with the same id is refused, never merged. */
  append(envelope: DecisionEnvelope): void {
    if (!verifyEnvelope(envelope)) throw new Error('Decision envelope hash does not match its content');
    this.db.prepare(`
      INSERT INTO decision_envelopes (id, envelope_version, kind, chat_id, input_message_id, evidence_json, verdict_json, decided_at, content_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      envelope.id, envelope.envelopeVersion, envelope.kind, envelope.chatId, envelope.evidence.inputMessageId,
      JSON.stringify(envelope.evidence), JSON.stringify(envelope.verdict), envelope.decidedAt, envelope.contentHash
    );
  }

  get(id: string): DecisionEnvelope | undefined {
    const row = this.db.prepare('SELECT * FROM decision_envelopes WHERE id = ?').get(id);
    return row === null ? undefined : parseRow(row);
  }

  listForChat(chatId: string, limit = 50): DecisionEnvelope[] {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200);
    return this.db.prepare('SELECT * FROM decision_envelopes WHERE chat_id = ? ORDER BY decided_at DESC, rowid DESC LIMIT ?')
      .all(chatId, bounded).map(parseRow);
  }

  forInput(chatId: string, inputMessageId: string): DecisionEnvelope[] {
    return this.db.prepare('SELECT * FROM decision_envelopes WHERE chat_id = ? AND input_message_id = ? ORDER BY decided_at ASC, rowid ASC')
      .all(chatId, inputMessageId).map(parseRow);
  }
}
