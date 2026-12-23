import type { Database } from 'bun:sqlite';
import {
  readChoice,
  readNullableSqliteNumber,
  readNullableSqliteText,
  readSqliteNumber,
  readSqliteText,
} from './sqlite-values';
import {
  DRAFT_CALIBRATION_MIN_SAMPLE,
  type JoinedRow,
  SHADOW_DEFAULT_TARGET_ERROR_RATE,
  addBucketCounts,
  clampConfidence,
  evaluateShadowScope,
  shadowScopeRows,
  wilsonLowerBound,
} from './draft-shadow-math';
import {
  type DraftCalibrationBucket,
  type DraftCalibrationIntent,
  type DraftCalibrationReport,
  type DraftCustomerOutcome,
  type DraftDecisionRecord,
  type DraftOutcomeEvent,
  type DraftOutcomeSummary,
  type DraftOwnerOutcomeRecord,
  type ShadowCalibrationReport,
} from './draft-outcome-types';
import {
  BUCKET_EDGES,
  type SqlRow,
  allRows,
  bucketIndex,
  emptyBuckets,
  finishBuckets,
  getRow,
  evaluateBucketCounts,
  parseFeatures,
} from './draft-outcome-rows';
export type {
  DraftCalibrationBucket,
  DraftCalibrationIntent,
  DraftCalibrationReport,
  DraftCustomerOutcome,
  DraftDecisionFeatures,
  DraftDecisionRecord,
  DraftOutcomeEvent,
  DraftOutcomeKind,
  DraftOutcomeSummary,
  DraftOwnerOutcome,
  DraftOwnerOutcomeRecord,
  ShadowCalibrationReport,
  ShadowCalibrationScope,
  ShadowCalibrationStatus,
  ShadowCandidateEvaluation,
  ShadowThresholdProjection,
} from './draft-outcome-types';
export {
  DRAFT_CALIBRATION_MIN_SAMPLE,
  SHADOW_CANDIDATE_THRESHOLDS,
  SHADOW_DEFAULT_TARGET_ERROR_RATE,
  computeEditRatio,
  evaluateShadowScope,
  wilsonLowerBound,
  wilsonUpperBound,
} from './draft-shadow-math';

/**
 * #297 slice 1: durable recording of autopilot draft decisions and their outcomes.
 *
 * Every reply decision the gate lets through is appended here with the features the
 * gate saw (model confidence, verdict, matched rule, threshold), and the owner's
 * eventual decision on the draft (accepted as-is, accepted with edits, rejected,
 * expired) plus the observable customer outcome are appended as later rows. The
 * store is append-only: rows are inserted once under a dedupe key and never
 * updated, so the calibration read below joins a decision to its outcomes by
 * `decision_key` and can be recomputed at any time. No reply or customer text is
 * stored — an edit is recorded as a normalized edit ratio only.
 *
 * This slice records and reports only. `evaluatePermission` does not read these
 * rows; replacing the fixed confidence threshold with a calibrated rule is the
 * follow-up that waits on the #297 decision brief picks. Slice 1c adds the
 * shadow calibrator over the same rows: it computes would-be calibrated
 * thresholds and their projected effects as decision-free evidence, and is
 * structurally barred from the gate (no gate module imports it, and a test
 * pins that separation).
 */

/** How long a sent reply is watched for an observable customer outcome. */
export const DRAFT_CUSTOMER_OUTCOME_WINDOW_MS = 72 * 60 * 60 * 1000;

const MAX_CALIBRATION_ROWS = 50_000;
const MAX_SWEEP_BATCH = 200;

export function ensureDraftOutcomesSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS draft_outcomes (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      decision_key TEXT NOT NULL,
      draft_id TEXT,
      brand_id TEXT NOT NULL DEFAULT 'default',
      chat_id TEXT NOT NULL,
      inbound_message_id TEXT,
      kind TEXT NOT NULL,
      intent TEXT,
      model_confidence REAL,
      gate_action TEXT,
      gate_reason TEXT,
      matched_rule_id TEXT,
      min_confidence REAL,
      agent_mode TEXT,
      features_json TEXT,
      outcome TEXT,
      edit_ratio REAL,
      send_intent_id TEXT,
      native_message_id TEXT,
      reply_latency_ms INTEGER,
      source TEXT,
      decided_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_draft_outcomes_decision ON draft_outcomes(decision_key, kind);');
  db.run('CREATE INDEX IF NOT EXISTS idx_draft_outcomes_intent ON draft_outcomes(brand_id, intent, decided_at DESC);');
  db.run('CREATE INDEX IF NOT EXISTS idx_draft_outcomes_chat ON draft_outcomes(chat_id, decided_at DESC);');
  db.run('CREATE INDEX IF NOT EXISTS idx_draft_outcomes_kind ON draft_outcomes(kind, outcome, decided_at DESC);');
}

export class DraftOutcomeStore {
  constructor(private readonly db: Database) {
    ensureDraftOutcomesSchema(db);
  }

  /** Appends a decision row; false when this decision was already recorded. */
  recordDecision(record: DraftDecisionRecord): boolean {
    const changed = this.db.prepare(`
      INSERT OR IGNORE INTO draft_outcomes (
        id, dedupe_key, decision_key, draft_id, brand_id, chat_id, inbound_message_id,
        kind, intent, model_confidence, gate_action, gate_reason, matched_rule_id,
        min_confidence, agent_mode, features_json, decided_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'decision', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      `decision:${record.decisionKey}`,
      record.decisionKey,
      record.draftId ?? null,
      record.brandId,
      record.chatId,
      record.inboundMessageId,
      record.intent,
      clampConfidence(record.modelConfidence),
      record.gateAction,
      record.gateReason,
      record.matchedRuleId ?? null,
      record.minConfidence ?? null,
      record.agentMode ?? null,
      record.features ? JSON.stringify(record.features) : null,
      record.decidedAt,
      record.decidedAt,
    );
    return changed.changes === 1;
  }

  private decisionRow(decisionKey: string): SqlRow | null {
    return getRow(this.db,
      'SELECT brand_id, chat_id, draft_id, inbound_message_id, intent FROM draft_outcomes WHERE decision_key = ? AND kind = ? LIMIT 1',
      [decisionKey, 'decision']);
  }

  /** Appends the owner's outcome; the first outcome recorded for a decision wins. */
  recordOwnerOutcome(record: DraftOwnerOutcomeRecord): boolean {
    const decision = this.decisionRow(record.decisionKey);
    if (!decision) return false;
    const changed = this.db.prepare(`
      INSERT OR IGNORE INTO draft_outcomes (
        id, dedupe_key, decision_key, draft_id, brand_id, chat_id, inbound_message_id,
        kind, intent, outcome, edit_ratio, send_intent_id, native_message_id, source,
        decided_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'owner_outcome', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      `owner:${record.decisionKey}`,
      record.decisionKey,
      readNullableSqliteText(decision, 'draft_id'),
      readSqliteText(decision, 'brand_id'),
      readSqliteText(decision, 'chat_id'),
      readNullableSqliteText(decision, 'inbound_message_id'),
      readNullableSqliteText(decision, 'intent'),
      record.outcome,
      record.editRatio ?? null,
      record.sendIntentId ?? null,
      record.nativeMessageId ?? null,
      record.source,
      record.decidedAt,
      record.decidedAt,
    );
    return changed.changes === 1;
  }

  private recordCustomerOutcome(decisionKey: string, outcome: DraftCustomerOutcome, replyLatencyMs: number | null, now: number): boolean {
    const decision = this.decisionRow(decisionKey);
    if (!decision) return false;
    const changed = this.db.prepare(`
      INSERT OR IGNORE INTO draft_outcomes (
        id, dedupe_key, decision_key, draft_id, brand_id, chat_id, inbound_message_id,
        kind, intent, outcome, reply_latency_ms, source, decided_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'customer_outcome', ?, ?, ?, 'customer_outcome_sweep', ?, ?)
    `).run(
      crypto.randomUUID(),
      `customer:${decisionKey}`,
      decisionKey,
      readNullableSqliteText(decision, 'draft_id'),
      readSqliteText(decision, 'brand_id'),
      readSqliteText(decision, 'chat_id'),
      readNullableSqliteText(decision, 'inbound_message_id'),
      readNullableSqliteText(decision, 'intent'),
      outcome,
      replyLatencyMs,
      now,
      now,
    );
    return changed.changes === 1;
  }

  listEvents(decisionKey: string): DraftOutcomeEvent[] {
    const rows = allRows(this.db, 'SELECT * FROM draft_outcomes WHERE decision_key = ? ORDER BY created_at ASC, kind ASC', [decisionKey]);
    return rows.map((row) => ({
      id: readSqliteText(row, 'id'),
      decisionKey: readSqliteText(row, 'decision_key'),
      draftId: readNullableSqliteText(row, 'draft_id') ?? undefined,
      brandId: readSqliteText(row, 'brand_id'),
      chatId: readSqliteText(row, 'chat_id'),
      inboundMessageId: readNullableSqliteText(row, 'inbound_message_id') ?? undefined,
      kind: readChoice(row.kind, ['decision', 'owner_outcome', 'customer_outcome'] as const, 'draft outcome kind'),
      intent: readNullableSqliteText(row, 'intent') ?? undefined,
      modelConfidence: readNullableSqliteNumber(row, 'model_confidence') ?? undefined,
      gateAction: readNullableSqliteText(row, 'gate_action') ?? undefined,
      gateReason: readNullableSqliteText(row, 'gate_reason') ?? undefined,
      matchedRuleId: readNullableSqliteText(row, 'matched_rule_id') ?? undefined,
      minConfidence: readNullableSqliteNumber(row, 'min_confidence') ?? undefined,
      agentMode: readNullableSqliteText(row, 'agent_mode') ?? undefined,
      features: row.features_json ? parseFeatures(row.features_json) : undefined,
      outcome: readNullableSqliteText(row, 'outcome') ?? undefined,
      editRatio: readNullableSqliteNumber(row, 'edit_ratio') ?? undefined,
      sendIntentId: readNullableSqliteText(row, 'send_intent_id') ?? undefined,
      nativeMessageId: readNullableSqliteText(row, 'native_message_id') ?? undefined,
      replyLatencyMs: readNullableSqliteNumber(row, 'reply_latency_ms') ?? undefined,
      source: readNullableSqliteText(row, 'source') ?? undefined,
      decidedAt: readSqliteNumber(row, 'decided_at'),
      createdAt: readSqliteNumber(row, 'created_at'),
    }));
  }

  /**
   * Appends observable customer outcomes for sends that have none yet. A customer
   * reply (or a terminal send failure) is recorded as soon as it is observed;
   * read/delivered/resolved verdicts wait until the observation window closes so
   * a late reply still wins. Also backfills `auto_sent` for autopilot decisions
   * whose accepted send was recorded while this process was down.
   */
  sweepCustomerOutcomes(now: number, windowMs: number = DRAFT_CUSTOMER_OUTCOME_WINDOW_MS): { examined: number; recorded: number; backfilled: number } {
    let backfilled = 0;
    const unconfirmed = allRows(this.db, `
      SELECT d.decision_key, d.chat_id, d.inbound_message_id
      FROM draft_outcomes d
      WHERE d.kind = 'decision' AND d.draft_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM draft_outcomes o WHERE o.decision_key = d.decision_key AND o.kind = 'owner_outcome')
      ORDER BY d.decided_at ASC LIMIT ?
    `, [MAX_SWEEP_BATCH]);
    for (const row of unconfirmed) {
      const sent = getRow(this.db, `
        SELECT id, native_message_id, updated_at FROM send_intents
        WHERE source_kind = 'autopilot' AND chat_id = ? AND reply_to_message_id = ?
          AND state IN ('accepted', 'delivered', 'read')
        ORDER BY created_at ASC LIMIT 1
      `, [readSqliteText(row, 'chat_id'), readNullableSqliteText(row, 'inbound_message_id')]);
      if (!sent) continue;
      if (this.recordOwnerOutcome({
        decisionKey: readSqliteText(row, 'decision_key'),
        outcome: 'auto_sent',
        sendIntentId: readSqliteText(sent, 'id'),
        nativeMessageId: readNullableSqliteText(sent, 'native_message_id') ?? undefined,
        source: 'customer_outcome_sweep_backfill',
        decidedAt: readSqliteNumber(sent, 'updated_at'),
      })) backfilled += 1;
    }

    const pending = allRows(this.db, `
      SELECT o.decision_key, o.chat_id, o.send_intent_id, o.native_message_id, o.decided_at
      FROM draft_outcomes o
      WHERE o.kind = 'owner_outcome' AND o.outcome IN ('accepted_as_is', 'accepted_edited', 'auto_sent')
        AND NOT EXISTS (SELECT 1 FROM draft_outcomes c WHERE c.decision_key = o.decision_key AND c.kind = 'customer_outcome')
      ORDER BY o.decided_at ASC LIMIT ?
    `, [MAX_SWEEP_BATCH]);

    let recorded = 0;
    for (const row of pending) {
      const decisionKey = readSqliteText(row, 'decision_key');
      const chatId = readSqliteText(row, 'chat_id');
      const sendIntentId = readNullableSqliteText(row, 'send_intent_id');
      if (!sendIntentId) continue;
      const intent = getRow(this.db, 'SELECT state, native_message_id, updated_at FROM send_intents WHERE id = ?', [sendIntentId]);
      if (!intent) continue;
      const state = readSqliteText(intent, 'state');
      if (state === 'failed' || state === 'superseded') {
        if (this.recordCustomerOutcome(decisionKey, 'not_delivered', null, now)) recorded += 1;
        continue;
      }
      if (state !== 'accepted' && state !== 'delivered' && state !== 'read') continue;
      const attempt = getRow(this.db, `
        SELECT finished_at FROM send_attempts WHERE intent_id = ? AND outcome = 'accepted' ORDER BY finished_at ASC LIMIT 1
      `, [sendIntentId]);
      const sentAt = attempt ? readNullableSqliteNumber(attempt, 'finished_at') ?? readSqliteNumber(intent, 'updated_at') : readSqliteNumber(intent, 'updated_at');
      const windowEnd = sentAt + windowMs;
      const reply = getRow(this.db, `
        SELECT MIN(timestamp) AS at FROM messages
        WHERE chat_id = ? AND is_from_me = 0 AND timestamp > ? AND timestamp <= ?
      `, [chatId, sentAt, windowEnd]);
      const repliedAt = reply ? readNullableSqliteNumber(reply, 'at') : null;
      if (repliedAt !== null) {
        if (this.recordCustomerOutcome(decisionKey, 'customer_replied', repliedAt - sentAt, now)) recorded += 1;
        continue;
      }
      if (now < windowEnd) continue;
      const chat = getRow(this.db, 'SELECT resolved_at FROM chats WHERE id = ?', [chatId]);
      const resolvedAt = chat ? readNullableSqliteNumber(chat, 'resolved_at') : null;
      const nativeId = readNullableSqliteText(row, 'native_message_id') ?? readNullableSqliteText(intent, 'native_message_id');
      const message = nativeId ? getRow(this.db, 'SELECT status FROM messages WHERE id = ?', [nativeId]) : null;
      const messageStatus = message ? readNullableSqliteText(message, 'status') ?? state : state;
      const outcome: DraftCustomerOutcome = resolvedAt !== null && resolvedAt > sentAt && resolvedAt <= windowEnd
        ? 'conversation_resolved'
        : messageStatus === 'read'
          ? 'read_no_reply'
          : messageStatus === 'delivered'
            ? 'delivered_no_reply'
            : 'no_observable_outcome';
      if (this.recordCustomerOutcome(decisionKey, outcome, null, now)) recorded += 1;
    }
    return { examined: pending.length, recorded, backfilled };
  }

  private joinedRows(brandId: string, since: number, until: number, intent?: string): JoinedRow[] {
    const rows = allRows(this.db, `
      SELECT d.decision_key, d.draft_id, d.chat_id, d.inbound_message_id, d.intent,
             d.model_confidence, d.features_json, d.decided_at,
             o.outcome AS owner_outcome, c.outcome AS customer_outcome
      FROM draft_outcomes d
      LEFT JOIN draft_outcomes o ON o.decision_key = d.decision_key AND o.kind = 'owner_outcome'
      LEFT JOIN draft_outcomes c ON c.decision_key = d.decision_key AND c.kind = 'customer_outcome'
      WHERE d.kind = 'decision' AND d.brand_id = ? AND d.decided_at >= ? AND d.decided_at <= ?
        AND (? IS NULL OR d.intent = ?)
      ORDER BY d.decided_at DESC LIMIT ?
    `, [brandId, since, until, intent ?? null, intent ?? null, MAX_CALIBRATION_ROWS]);
    return rows.map((row) => ({
      decisionKey: readSqliteText(row, 'decision_key'),
      draftId: readNullableSqliteText(row, 'draft_id'),
      chatId: readSqliteText(row, 'chat_id'),
      inboundMessageId: readNullableSqliteText(row, 'inbound_message_id'),
      intent: readNullableSqliteText(row, 'intent') ?? 'unknown',
      confidence: readNullableSqliteNumber(row, 'model_confidence') ?? 0,
      features: parseFeatures(row.features_json),
      decidedAt: readSqliteNumber(row, 'decided_at'),
      ownerOutcome: readNullableSqliteText(row, 'owner_outcome'),
      customerOutcome: readNullableSqliteText(row, 'customer_outcome'),
    }));
  }

  /**
   * Joined decision rows with stood-down auto decisions removed: an auto-send
   * decision whose turn was stood down into a held draft has a sibling draft
   * decision on the same inbound message; the draft decision is the one the
   * owner labels, so the auto row counts as superseded, not pending.
   */
  private liveJoinedRows(brandId: string, since: number, until: number, intent?: string): { live: JoinedRow[]; superseded: number } {
    const rows = this.joinedRows(brandId, since, until, intent);
    const draftedInbound = new Set(rows.filter((r) => r.draftId !== null && r.inboundMessageId).map((r) => r.inboundMessageId));
    const live = rows.filter((r) => !(r.draftId === null && r.inboundMessageId && draftedInbound.has(r.inboundMessageId) && r.ownerOutcome !== 'auto_sent'));
    return { live, superseded: rows.length - live.length };
  }

  calibration(options: { brandId?: string; intent?: string; since?: number; until?: number; threshold?: number; now?: number } = {}): DraftCalibrationReport {
    const now = options.now ?? Date.now();
    const brandId = options.brandId ?? 'default';
    const since = options.since ?? 0;
    const until = options.until ?? now;
    const threshold = options.threshold ?? 0.75;
    const { live, superseded } = this.liveJoinedRows(brandId, since, until, options.intent);

    const totals = {
      decisions: live.length, drafted: 0, autoSent: 0, decided: 0, pending: 0, superseded,
      acceptedAsIs: 0, acceptedEdited: 0, rejected: 0, expired: 0,
      toolDrafts: 0, deterministic: 0, customerOutcomesRecorded: 0, customerReplied: 0,
    };
    const overallBuckets = emptyBuckets();
    const byIntent = new Map<string, { rows: JoinedRow[]; buckets: DraftCalibrationBucket[] }>();
    let thresholdDecided = 0;
    let thresholdErrors = 0;

    for (const row of live) {
      const bucketed = !row.features.toolDraft && !row.features.deterministic;
      if (row.features.toolDraft) totals.toolDrafts += 1;
      if (row.features.deterministic) totals.deterministic += 1;
      if (row.draftId !== null) totals.drafted += 1;
      if (row.ownerOutcome === 'auto_sent') totals.autoSent += 1;
      if (row.customerOutcome) {
        totals.customerOutcomesRecorded += 1;
        if (row.customerOutcome === 'customer_replied') totals.customerReplied += 1;
      }
      const decided = row.ownerOutcome === 'accepted_as_is' || row.ownerOutcome === 'accepted_edited' || row.ownerOutcome === 'rejected';
      if (row.ownerOutcome === 'expired') totals.expired += 1;
      if (!decided && row.ownerOutcome !== 'auto_sent' && row.ownerOutcome !== 'expired') totals.pending += 1;
      let group = byIntent.get(row.intent);
      if (!group) {
        group = { rows: [], buckets: emptyBuckets() };
        byIntent.set(row.intent, group);
      }
      group.rows.push(row);
      if (decided && bucketed) {
        totals.decided += 1;
        if (row.ownerOutcome === 'accepted_as_is') totals.acceptedAsIs += 1;
        if (row.ownerOutcome === 'accepted_edited') totals.acceptedEdited += 1;
        if (row.ownerOutcome === 'rejected') totals.rejected += 1;
        const bucket = overallBuckets[bucketIndex(row.confidence)];
        const intentBucket = group.buckets[bucketIndex(row.confidence)];
        if (!bucket || !intentBucket) throw new Error('calibration bucket out of range');
        bucket.decided += 1;
        if (row.ownerOutcome === 'accepted_as_is') bucket.acceptedAsIs += 1;
        if (row.ownerOutcome === 'accepted_edited') bucket.acceptedEdited += 1;
        if (row.ownerOutcome === 'rejected') bucket.rejected += 1;
        intentBucket.decided += 1;
        if (row.ownerOutcome === 'accepted_as_is') intentBucket.acceptedAsIs += 1;
        if (row.ownerOutcome === 'accepted_edited') intentBucket.acceptedEdited += 1;
        if (row.ownerOutcome === 'rejected') intentBucket.rejected += 1;
        if (row.confidence >= threshold) {
          thresholdDecided += 1;
          if (row.ownerOutcome !== 'accepted_as_is') thresholdErrors += 1;
        }
      }
    }

    const intents: DraftCalibrationIntent[] = [...byIntent.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([intent, group]) => {
        const bucketed = group.rows.filter((r) => !r.features.toolDraft && !r.features.deterministic);
        const decidedRows = bucketed.filter((r) => r.ownerOutcome === 'accepted_as_is' || r.ownerOutcome === 'accepted_edited' || r.ownerOutcome === 'rejected');
        const asIs = decidedRows.filter((r) => r.ownerOutcome === 'accepted_as_is').length;
        const drafted = group.rows.filter((r) => r.draftId !== null).length;
        const autoSent = group.rows.filter((r) => r.ownerOutcome === 'auto_sent').length;
        const sentRows = group.rows.filter((r) => r.customerOutcome !== null);
        const atThreshold = decidedRows.filter((r) => r.confidence >= threshold);
        return {
          intent,
          decisions: group.rows.length,
          drafted,
          autoSent,
          coverage: autoSent + drafted > 0 ? autoSent / (autoSent + drafted) : null,
          decided: decidedRows.length,
          acceptedAsIs: asIs,
          acceptedEdited: decidedRows.filter((r) => r.ownerOutcome === 'accepted_edited').length,
          rejected: decidedRows.filter((r) => r.ownerOutcome === 'rejected').length,
          expired: group.rows.filter((r) => r.ownerOutcome === 'expired').length,
          pending: group.rows.filter((r) => !r.ownerOutcome).length,
          acceptanceRate: decidedRows.length > 0 ? asIs / decidedRows.length : null,
          wilsonLowerBound: wilsonLowerBound(asIs, decidedRows.length),
          estimatedErrorAtThreshold: {
            decided: atThreshold.length,
            errors: atThreshold.filter((r) => r.ownerOutcome !== 'accepted_as_is').length,
            rate: atThreshold.length > 0 ? atThreshold.filter((r) => r.ownerOutcome !== 'accepted_as_is').length / atThreshold.length : null,
          },
          calibrationReady: decidedRows.length >= DRAFT_CALIBRATION_MIN_SAMPLE,
          customerReplyRate: sentRows.length > 0 ? sentRows.filter((r) => r.customerOutcome === 'customer_replied').length / sentRows.length : null,
          buckets: finishBuckets(group.buckets),
        };
      });

    return {
      generatedAt: now,
      brandId,
      since,
      until,
      threshold,
      minSample: DRAFT_CALIBRATION_MIN_SAMPLE,
      totals,
      coverage: totals.autoSent + totals.drafted > 0 ? totals.autoSent / (totals.autoSent + totals.drafted) : null,
      acceptanceRate: totals.decided > 0 ? totals.acceptedAsIs / totals.decided : null,
      estimatedErrorAtThreshold: {
        decided: thresholdDecided,
        errors: thresholdErrors,
        rate: thresholdDecided > 0 ? thresholdErrors / thresholdDecided : null,
      },
      buckets: finishBuckets(overallBuckets),
      intents,
    };
  }

  /**
   * #297 slice 1c: shadow calibration over recorded outcomes. Computes the
   * would-be calibrated threshold per intent and pooled, with projections of
   * what it would have done on the recorded decided drafts. Read-only: the
   * report is never written back; only the raise-only calibrated gate reads it.
   */
  shadowCalibration(options: { brandId?: string; intent?: string; since?: number; until?: number; targetErrorRate?: number; currentThreshold?: number; now?: number } = {}): ShadowCalibrationReport {
    const now = options.now ?? Date.now();
    const brandId = options.brandId ?? 'default';
    const since = options.since ?? 0;
    const until = options.until ?? now;
    const targetErrorRate = options.targetErrorRate ?? SHADOW_DEFAULT_TARGET_ERROR_RATE;
    const currentThreshold = options.currentThreshold ?? 0.75;
    const { live } = this.liveJoinedRows(brandId, since, until, options.intent);

    // Same decided population as calibration(): owner-labeled drafts, with
    // tool and deterministic drafts excluded from the confidence math.
    const decidedRows = live.filter((r) =>
      !r.features.toolDraft && !r.features.deterministic
      && (r.ownerOutcome === 'accepted_as_is' || r.ownerOutcome === 'accepted_edited' || r.ownerOutcome === 'rejected'));
    const intentsPresent = [...new Set(live.map((r) => r.intent))].toSorted((a, b) => a.localeCompare(b));
    const intents = intentsPresent.map((intent) => evaluateShadowScope(
      shadowScopeRows(decidedRows.filter((r) => r.intent === intent)),
      { intent, targetErrorRate, currentThreshold },
    ));
    return {
      generatedAt: now,
      brandId,
      since,
      until,
      mode: 'shadow',
      applied: false,
      targetErrorRate,
      currentThreshold,
      minSample: DRAFT_CALIBRATION_MIN_SAMPLE,
      global: evaluateShadowScope(shadowScopeRows(decidedRows), { targetErrorRate, currentThreshold }),
      intents,
      candidateIntents: intents.filter((scope) => scope.status === 'candidate_found').length,
    };
  }

  /**
   * Shadow candidate counts for the cheap summary path: one grouped query
   * over confidence buckets (candidate thresholds are bucket edges, so the
   * grouped counts evaluate exactly), scored by the same core as the report.
   */
  private shadowSummary(brandId: string): { shadowCandidateIntents: number; shadowGlobalCandidate: number | null } {
    const bucketCase = BUCKET_EDGES.slice(1, -1)
      .map((edge, i) => `WHEN d.model_confidence >= ${edge} THEN ${i + 1}`)
      .toReversed()
      .join(' ');
    const rows = allRows(this.db, `
      SELECT d.intent AS intent,
             CASE ${bucketCase} ELSE 0 END AS bucket,
             COUNT(*) AS decided,
             SUM(CASE WHEN o.outcome = 'accepted_as_is' THEN 1 ELSE 0 END) AS as_is
      FROM draft_outcomes d
      JOIN draft_outcomes o ON o.decision_key = d.decision_key AND o.kind = 'owner_outcome'
      WHERE d.kind = 'decision' AND d.brand_id = ?
        AND o.outcome IN ('accepted_as_is', 'accepted_edited', 'rejected')
        AND COALESCE(json_extract(d.features_json, '$.toolDraft'), 0) = 0
        AND COALESCE(json_extract(d.features_json, '$.deterministic'), 0) = 0
      GROUP BY d.intent, bucket
    `, [brandId]);
    const byIntent = new Map<string, Map<number, { decided: number; asIs: number }>>();
    const globalBuckets = new Map<number, { decided: number; asIs: number }>();
    for (const row of rows) {
      const intent = readNullableSqliteText(row, 'intent') ?? 'unknown';
      const bucket = readSqliteNumber(row, 'bucket');
      const decided = readSqliteNumber(row, 'decided');
      const asIs = readSqliteNumber(row, 'as_is');
      let intentBuckets = byIntent.get(intent);
      if (!intentBuckets) {
        intentBuckets = new Map();
        byIntent.set(intent, intentBuckets);
      }
      addBucketCounts(intentBuckets, bucket, decided, asIs);
      addBucketCounts(globalBuckets, bucket, decided, asIs);
    }
    return {
      shadowCandidateIntents: [...byIntent.values()].filter((buckets) => evaluateBucketCounts(buckets).status === 'candidate_found').length,
      shadowGlobalCandidate: evaluateBucketCounts(globalBuckets).candidateThreshold,
    };
  }

  /** Cheap aggregate for status and doctor surfaces. */
  summary(brandId = 'default'): DraftOutcomeSummary {
    const row = getRow(this.db, `
      SELECT
        SUM(CASE WHEN kind = 'decision' THEN 1 ELSE 0 END) AS decisions,
        SUM(CASE WHEN kind = 'decision' AND draft_id IS NOT NULL THEN 1 ELSE 0 END) AS drafted,
        SUM(CASE WHEN kind = 'owner_outcome' AND outcome = 'auto_sent' THEN 1 ELSE 0 END) AS auto_sent,
        SUM(CASE WHEN kind = 'owner_outcome' AND outcome IN ('accepted_as_is', 'accepted_edited', 'rejected') THEN 1 ELSE 0 END) AS decided,
        SUM(CASE WHEN kind = 'owner_outcome' AND outcome = 'accepted_as_is' THEN 1 ELSE 0 END) AS accepted_as_is,
        MAX(decided_at) AS last_decided_at
      FROM draft_outcomes WHERE brand_id = ?
    `, [brandId]);
    const num = (key: string): number => (row ? readNullableSqliteNumber(row, key) ?? 0 : 0);
    const ready = getRow(this.db, `
      SELECT COUNT(*) AS c FROM (
        SELECT d.intent FROM draft_outcomes d
        JOIN draft_outcomes o ON o.decision_key = d.decision_key AND o.kind = 'owner_outcome'
        WHERE d.kind = 'decision' AND d.brand_id = ? AND o.outcome IN ('accepted_as_is', 'accepted_edited', 'rejected')
        GROUP BY d.intent HAVING COUNT(*) >= ?
      )
    `, [brandId, DRAFT_CALIBRATION_MIN_SAMPLE]);
    const decisions = num('decisions');
    const drafted = num('drafted');
    const autoSent = num('auto_sent');
    const decided = num('decided');
    const shadow = this.shadowSummary(brandId);
    return {
      decisions,
      drafted,
      autoSent,
      decided,
      pending: Math.max(0, decisions - decided - autoSent),
      acceptanceRate: decided > 0 ? num('accepted_as_is') / decided : null,
      coverage: autoSent + drafted > 0 ? autoSent / (autoSent + drafted) : null,
      calibrationReadyIntents: ready ? readNullableSqliteNumber(ready, 'c') ?? 0 : 0,
      lastDecidedAt: row ? readNullableSqliteNumber(row, 'last_decided_at') : null,
      shadowCandidateIntents: shadow.shadowCandidateIntents,
      shadowGlobalCandidate: shadow.shadowGlobalCandidate,
      shadowTargetErrorRate: SHADOW_DEFAULT_TARGET_ERROR_RATE,
    };
  }
}

/** Decision key for an autopilot auto-send decision (no draft exists). */
export function autoDecisionKey(chatId: string, inboundMessageId: string): string {
  return `auto:${chatId}:${inboundMessageId}`;
}
