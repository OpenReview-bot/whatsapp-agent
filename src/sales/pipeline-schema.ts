import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, migrateOwnedDatabase } from '../persistence/sqlite/migrations';

const STAGE_CHECK = `CHECK (stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost'))`;
const STAGE_SANITIZE = `CASE WHEN stage IN ('discovery', 'value_framing', 'objection_handling', 'closing', 'post_sale', 'lost') THEN stage ELSE 'discovery' END`;
const DEAL_COLUMNS: readonly [string, string][] = [
  ['value_cents', 'value_cents INTEGER'],
  ['currency', 'currency TEXT'],
  ['expected_close_at', 'expected_close_at INTEGER'],
  ['stage_entered_at', 'stage_entered_at INTEGER'],
  ['created_at', 'created_at INTEGER'],
  ['lost_reason', 'lost_reason TEXT'],
  ['lost_from_stage', 'lost_from_stage TEXT'],
  ['won_reason', 'won_reason TEXT'],
  ['outcome_at', 'outcome_at INTEGER'],
  ['next_action_due_at', 'next_action_due_at INTEGER'],
  ['next_action_state', "next_action_state TEXT NOT NULL DEFAULT 'none'"],
  ['recurring_value_cents', 'recurring_value_cents INTEGER'],
  ['recurring_period', 'recurring_period TEXT'],
  ['probability_pct', 'probability_pct INTEGER'],
  ['quote_expires_at', 'quote_expires_at INTEGER']
];

/**
 * Schema and migrations of the sales pipeline database (split out of pipeline-store.ts for #270).
 * PipelineStore runs migratePipelineSchema once when it opens.
 */
export function migratePipelineSchema(db: Database): void {
  migrateOwnedDatabase(db, 'sales.pipeline', [
    { version: 1, name: 'baseline', up: () => createBaselineSchema(db) },
    { version: 2, name: 'stage-machine', up: () => createStageMachineSchema(db) },
    { version: 3, name: 'pipeline-intelligence', up: () => createIntelligenceSchema(db) },
    { version: 4, name: 'radar-alerts', up: () => createRadarAlertsSchema(db) },
    // #943: the owner's delivery window; both null means no estimate.
    { version: 5, name: 'delivery-estimate', up: () => {
      addColumnIfMissing(db, 'sales_configs', 'delivery_estimate_min_days', 'delivery_estimate_min_days INTEGER');
      addColumnIfMissing(db, 'sales_configs', 'delivery_estimate_max_days', 'delivery_estimate_max_days INTEGER');
    } }
  ]);
}

/**
 * #460: rebuild sales_deals with a stage CHECK backstop (the transition graph
 * in stage-machine.ts stays the enforcement layer) and BANT qualification
 * storage, plus the append-only stage-transition history. Legacy rows with a
 * stage outside the enum land at discovery, matching checkedStage reads.
 */
function createStageMachineSchema(db: Database) {
  db.run('ALTER TABLE sales_deals RENAME TO sales_deals_v1');
  db.run(`
    CREATE TABLE sales_deals (
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      stage TEXT NOT NULL ${STAGE_CHECK},
      intent_score INTEGER NOT NULL,
      detected_signals_json TEXT NOT NULL,
      active_objection TEXT,
      recommended_skus_json TEXT NOT NULL,
      quoted_total_cents INTEGER,
      discount_applied_pct INTEGER NOT NULL DEFAULT 0,
      next_best_action TEXT NOT NULL,
      qualification_json TEXT NOT NULL DEFAULT '{}',
      turn_count INTEGER NOT NULL DEFAULT 1,
      last_updated_at INTEGER NOT NULL,
      PRIMARY KEY (brand_id, chat_id)
    )
  `);
  db.run(`
    INSERT INTO sales_deals (
      brand_id, chat_id, stage, intent_score, detected_signals_json, active_objection,
      recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
      qualification_json, turn_count, last_updated_at
    )
    SELECT brand_id, chat_id, ${STAGE_SANITIZE}, intent_score, detected_signals_json, active_objection,
      recommended_skus_json, quoted_total_cents, discount_applied_pct, next_best_action,
      '{}', turn_count, last_updated_at
    FROM sales_deals_v1
  `);
  db.run('DROP TABLE sales_deals_v1');
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_stage_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      from_stage TEXT,
      to_stage TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT 'system',
      at INTEGER NOT NULL
    )
  `);
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_sales_stage_transitions_deal ON sales_stage_transitions(brand_id, chat_id, at)'
  );
  db.run(`
    INSERT INTO sales_stage_transitions (brand_id, chat_id, from_stage, to_stage, reason, actor, at)
    SELECT brand_id, chat_id, NULL, stage, 'backfilled at schema v2', 'system', last_updated_at FROM sales_deals
  `);
}

/** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
function createBaselineSchema(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_deals (
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      intent_score INTEGER NOT NULL,
      detected_signals_json TEXT NOT NULL,
      active_objection TEXT,
      recommended_skus_json TEXT NOT NULL,
      quoted_total_cents INTEGER,
      discount_applied_pct INTEGER NOT NULL DEFAULT 0,
      next_best_action TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 1,
      last_updated_at INTEGER NOT NULL,
      PRIMARY KEY (brand_id, chat_id)
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_deals_brand ON sales_deals(brand_id, last_updated_at DESC)');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_configs (
      brand_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      persona_style TEXT NOT NULL,
      dialect TEXT NOT NULL,
      max_discount_pct INTEGER NOT NULL,
      require_approval_above_cents INTEGER NOT NULL,
      auto_followup_hours INTEGER NOT NULL,
      value_proposition TEXT NOT NULL,
      guarantee_statement TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      followup_template TEXT NOT NULL DEFAULT ''
    )
  `);
  addColumnIfMissing(db, 'sales_configs', 'followup_template', "followup_template TEXT NOT NULL DEFAULT ''");
}

/**
 * #465: deal value/dates/outcome/next-action columns, the append-only
 * sales_deal_events ledger, per-brand pipeline settings, custom loss
 * reasons, the owner next-action inbox, and stage checklists. Written with
 * addColumnIfMissing / IF NOT EXISTS so it composes with PR #474's v2
 * stage-machine migration in either merge order (renumber to v3 if #474
 * lands first).
 */
function createIntelligenceSchema(db: Database) {
  for (const [column, definition] of DEAL_COLUMNS) {
    addColumnIfMissing(db, 'sales_deals', column, definition);
  }
  db.run('UPDATE sales_deals SET stage_entered_at = last_updated_at WHERE stage_entered_at IS NULL');
  db.run('UPDATE sales_deals SET created_at = last_updated_at WHERE created_at IS NULL');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_deal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      type TEXT NOT NULL,
      from_stage TEXT,
      to_stage TEXT,
      stage_snapshot TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL DEFAULT 'system',
      at INTEGER NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}'
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_deal_events_deal ON sales_deal_events(brand_id, chat_id, at, id)');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_pipeline_settings (
      brand_id TEXT PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_loss_reasons (
      brand_id TEXT NOT NULL,
      code TEXT NOT NULL,
      category TEXT NOT NULL,
      label TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (brand_id, code)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_next_action_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id TEXT NOT NULL,
      chat_id TEXT,
      kind TEXT NOT NULL DEFAULT 'next_action',
      text TEXT NOT NULL,
      due_at INTEGER,
      proposed_reason TEXT,
      status TEXT NOT NULL DEFAULT 'proposed',
      inbox_reason TEXT,
      actor TEXT NOT NULL DEFAULT 'system',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_by TEXT
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_proposals_brand ON sales_next_action_proposals(brand_id, status, id)');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_deal_checklist_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      item TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      entry_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      done_at INTEGER
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_checklist_deal ON sales_deal_checklist_items(brand_id, chat_id, entry_seq)');
  // Backfill one stage event per pre-existing deal so time-in-stage and
  // calibration have a starting snapshot; marked backfilled in the payload.
  db.run(`
    INSERT INTO sales_deal_events (brand_id, chat_id, type, from_stage, to_stage, stage_snapshot, actor, at, payload_json)
    SELECT brand_id, chat_id, 'stage_changed', NULL, stage, stage, 'system', last_updated_at, '{"backfilled":true}'
    FROM sales_deals
    WHERE NOT EXISTS (
      SELECT 1 FROM sales_deal_events e WHERE e.brand_id = sales_deals.brand_id AND e.chat_id = sales_deals.chat_id
    )
  `);
}

/**
 * #465 remainder: durable radar-alert state (one row per deal) and the
 * append-only decision ledger. Both tables hold metadata only — risk
 * codes, days, scores — so alerting survives restarts without ever
 * storing customer text.
 */
function createRadarAlertsSchema(db: Database) {
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_radar_alerts (
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
      severity TEXT NOT NULL,
      severity_score REAL NOT NULL,
      peak_severity_score REAL NOT NULL,
      risks_json TEXT NOT NULL DEFAULT '[]',
      stage TEXT NOT NULL,
      first_raised_at INTEGER NOT NULL,
      last_evaluated_at INTEGER NOT NULL,
      last_alerted_at INTEGER,
      alert_count INTEGER NOT NULL DEFAULT 0,
      next_due_at INTEGER,
      resolved_at INTEGER,
      resolved_reason TEXT,
      PRIMARY KEY (brand_id, chat_id)
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_radar_alerts_brand_status ON sales_radar_alerts(brand_id, status, severity_score DESC)');
  db.run(`
    CREATE TABLE IF NOT EXISTS sales_radar_alert_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL,
      severity_score REAL NOT NULL,
      rules_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sales_radar_alert_events_deal ON sales_radar_alert_events(brand_id, chat_id, at, id)');
}
