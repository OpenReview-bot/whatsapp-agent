/**
 * Agent draft storage for SqliteStore, moved out of db.ts (#270) with no behavior change: saving
 * and reading drafts, holds, status changes, expiry, and the decision and owner outcomes that
 * draft changes record in the draft outcome store.
 */
import type { Database } from 'bun:sqlite';
import { decodeDraft, sqliteRow, textColumn } from './db-decoders';
import type { DraftOutcomeStore } from './draft-outcomes';
import type { AgentDraft } from './types';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

export class DraftStore {
  constructor(
    private readonly db: Database,
    private readonly brandId: string,
    private readonly draftOutcomeStore: DraftOutcomeStore,
  ) {}

  /**
   * #495: expire pending drafts whose answered message was corrected —
   * drafts answering it directly and drafts answering a message that
   * quotes it (their context carried the stale text).
   */
  expireDraftsForAnsweredMessage(chatId: string, messageId: string): string[] {
    const rows = this.db.query(`
      UPDATE drafts SET status = 'expired'
      WHERE status = 'pending' AND chat_id = ?
        AND (incoming_message_id = ?
          OR incoming_message_id IN (SELECT id FROM messages WHERE chat_id = ? AND reply_to_id = ?))
      RETURNING id;
    `).all(chatId, messageId, chatId, messageId);
    return rows.map((row) => textColumn(sqliteRow(row), 'id'));
  }

  saveDraft(draft: AgentDraft) {
    const stmt = this.db.prepare(`
      INSERT INTO drafts (id, chat_id, incoming_message_id, incoming_text, proposed_reply, reasoning, confidence, status, created_at, tool_call, executive, expires_at, hold, claim_gate, rule_trace, prompt_stamp, intent, gate_json, poll_json, share_selection, send_as_voice_note, interactive_json)
      VALUES ($id, $chat_id, $incoming_message_id, $incoming_text, $proposed_reply, $reasoning, $confidence, $status, $created_at, $tool_call, $executive, $expires_at, $hold, $claim_gate, $rule_trace, $prompt_stamp, $intent, $gate_json, $poll_json, $share_selection, $send_as_voice_note, $interactive_json)
      ON CONFLICT(id) DO UPDATE SET
        proposed_reply = excluded.proposed_reply,
        status = excluded.status,
        tool_call = excluded.tool_call,
        expires_at = excluded.expires_at,
        hold = excluded.hold,
        claim_gate = excluded.claim_gate,
        rule_trace = excluded.rule_trace,
        prompt_stamp = excluded.prompt_stamp,
        intent = COALESCE(drafts.intent, excluded.intent),
        gate_json = COALESCE(drafts.gate_json, excluded.gate_json),
        poll_json = excluded.poll_json,
        share_selection = excluded.share_selection,
        send_as_voice_note = excluded.send_as_voice_note,
        interactive_json = excluded.interactive_json;
    `);

    stmt.run({
      $id: draft.id,
      $chat_id: draft.chatId,
      $incoming_message_id: draft.incomingMessageId,
      $incoming_text: draft.incomingText,
      $proposed_reply: draft.proposedReply,
      $reasoning: draft.reasoning,
      $confidence: draft.confidence,
      $status: draft.status,
      $created_at: draft.createdAt,
      $tool_call: draft.toolCall ? JSON.stringify(draft.toolCall) : null,
      $executive: draft.executive ? JSON.stringify(draft.executive) : null,
      $expires_at: draft.expiresAt ?? null,
      $hold: draft.hold ? JSON.stringify(draft.hold) : null,
      $claim_gate: draft.claimGate ? JSON.stringify(draft.claimGate) : null,
      $rule_trace: draft.ruleTrace ? JSON.stringify(draft.ruleTrace) : null,
      $prompt_stamp: draft.promptStamp ? JSON.stringify(draft.promptStamp) : null,
      $intent: draft.intent ?? null,
      $gate_json: draft.gate ? JSON.stringify(draft.gate) : null,
      $poll_json: draft.poll ? JSON.stringify(draft.poll) : null,
      $share_selection: draft.shareSelection ? JSON.stringify(draft.shareSelection) : null,
      $send_as_voice_note: draft.sendAsVoiceNote === true ? 1 : null,
      $interactive_json: draft.interactive ? JSON.stringify(draft.interactive) : null
    });
    this.recordDraftDecisionOutcome(draft);
  }

  /**
   * #297: every customer draft's decision is appended to draft_outcomes at save
   * time — the one choke point every draft creation path passes through.
   * Executive drafts (messages to employees) are excluded: their outcomes teach
   * the executive assistant, never the customer autopilot gate. Recording is
   * best-effort beside the draft write; a failure is logged, never fatal.
   */
  private recordDraftDecisionOutcome(draft: AgentDraft): void {
    if (draft.executive) return;
    try {
      this.draftOutcomeStore.recordDecision({
        decisionKey: draft.id,
        draftId: draft.id,
        brandId: this.brandId,
        chatId: draft.chatId,
        inboundMessageId: draft.incomingMessageId,
        intent: draft.intent ?? 'unknown',
        modelConfidence: draft.confidence,
        gateAction: draft.gate?.action ?? 'draft',
        gateReason: draft.gate?.reason ?? (draft.toolCall ? 'tool_approval_required' : 'draft_created'),
        matchedRuleId: draft.gate?.matchedRuleId ?? null,
        minConfidence: draft.gate?.minConfidence,
        agentMode: draft.gate?.agentMode,
        features: {
          ...draft.gate?.features,
          toolDraft: draft.gate?.features?.toolDraft ?? Boolean(draft.toolCall),
          replyChars: draft.gate?.features?.replyChars ?? draft.proposedReply.length
        },
        decidedAt: draft.createdAt
      });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draft.id, error: describeErrorDetail(err) });
    }
  }

  getDraft(id: string): AgentDraft | undefined {
    const row = this.db.query('SELECT * FROM drafts WHERE id = ? LIMIT 1;').get(id);
    return row === null ? undefined : decodeDraft(row);
  }

  /** #320 backfill source: every draft still carrying a claim-gate record, oldest first.
   * Drafts whose stored gate record no longer decodes are skipped, never guessed at. */
  listClaimGateDrafts(chatId?: string): AgentDraft[] {
    const rows = chatId
      ? this.db.query('SELECT * FROM drafts WHERE claim_gate IS NOT NULL AND chat_id = ? ORDER BY created_at ASC, id ASC;').all(chatId)
      : this.db.query('SELECT * FROM drafts WHERE claim_gate IS NOT NULL ORDER BY chat_id ASC, created_at ASC, id ASC;').all();
    return rows.map(decodeDraft).filter((draft) => draft.claimGate !== undefined);
  }

  /** #415: expire due held drafts; idempotent, returns the ids expired by this call. */
  expirePendingDrafts(now: number = Date.now()): string[] {
    const rows = this.db.query('SELECT id FROM drafts WHERE status = "pending" AND expires_at IS NOT NULL AND expires_at <= ?;').all(now);
    const ids = rows.map((row) => textColumn(sqliteRow(row), 'id'));
    if (ids.length > 0) {
      this.db.run('UPDATE drafts SET status = "expired" WHERE status = "pending" AND expires_at IS NOT NULL AND expires_at <= ?;', [now]);
      for (const id of ids) this.recordDraftOwnerOutcome(id, 'expired', 'draft_expiry_sweep', now);
    }
    return ids;
  }

  /** #297: appends an owner outcome for a draft transition; best-effort beside the transition. */
  private recordDraftOwnerOutcome(draftId: string, outcome: 'rejected' | 'expired', source: string, now: number): void {
    try {
      // A draft pending across the upgrade has no decision row yet; backfill
      // one from the draft itself so its label is not lost (idempotent).
      const draft = this.getDraft(draftId);
      if (draft && !draft.executive) this.recordDraftDecisionOutcome(draft);
      this.draftOutcomeStore.recordOwnerOutcome({ decisionKey: draftId, outcome, source, decidedAt: now });
    } catch (err: unknown) {
      logEvent('warn', 'draft_outcome_record_failed', { draft: draftId, error: describeErrorDetail(err) });
    }
  }

  /** #415: annotate a still-pending draft as held; a decided draft is never re-held. */
  setDraftHold(id: string, hold: AgentDraft['hold'], expiresAt?: number): AgentDraft | undefined {
    if (!hold) return undefined;
    const changed = this.db.prepare(
      'UPDATE drafts SET hold = ?, expires_at = ? WHERE id = ? AND status = "pending";'
    ).run(JSON.stringify(hold), expiresAt ?? null, id);
    return changed.changes === 1 ? this.getDraft(id) : undefined;
  }

  /** #415: a newer turn or an owner send supersedes earlier held drafts for the chat. */
  expireHeldDraftsForChat(chatId: string, exceptId?: string, createdThrough = Number.MAX_SAFE_INTEGER): string[] {
    const rows = this.db.query(`
      UPDATE drafts SET status = 'expired'
      WHERE status = 'pending' AND hold IS NOT NULL AND chat_id = ?
        AND created_at <= ? AND (? IS NULL OR id != ?)
      RETURNING id;
    `).all(chatId, createdThrough, exceptId ?? null, exceptId ?? null);
    const ids = rows.map((row) => textColumn(sqliteRow(row), 'id'));
    for (const id of ids) this.recordDraftOwnerOutcome(id, 'expired', 'draft_superseded', Date.now());
    return ids;
  }

  getPendingDrafts(chatId?: string): AgentDraft[] {
    this.expirePendingDrafts();
    const rows = chatId
      ? this.db.query('SELECT * FROM drafts WHERE status = "pending" AND chat_id = ? ORDER BY created_at DESC;').all(chatId)
      : this.db.query('SELECT * FROM drafts WHERE status = "pending" ORDER BY created_at DESC;').all();
    return rows.map(decodeDraft);
  }

  updateDraftStatus(id: string, status: AgentDraft['status'], newReply?: string): AgentDraft | undefined {
    // An expired draft is terminal: later transitions never revive or rewrite it.
    const before = this.getDraft(id);
    if (before?.status === 'expired') return before;
    if (newReply) {
      this.db.run('UPDATE drafts SET status = ?, proposed_reply = ? WHERE id = ?;', [status, newReply, id]);
    } else {
      this.db.run('UPDATE drafts SET status = ? WHERE id = ?;', [status, id]);
    }
    // #297: a rejection or expiry decided through this choke point (API, MCP,
    // approval races) is the owner's label for the draft's decision.
    if (before?.status === 'pending' && (status === 'rejected' || status === 'expired')) {
      this.recordDraftOwnerOutcome(id, status, 'draft_status_transition', Date.now());
    }
    return this.getDraft(id);
  }
}
