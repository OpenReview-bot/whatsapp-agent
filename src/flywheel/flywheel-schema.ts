import type { Database } from 'bun:sqlite';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the flywheel database (split out of flywheel-store.ts for #270).
 * FlywheelStore runs migrateFlywheelSchema once when it opens.
 */
export function migrateFlywheelSchema(database: Database): void {
  migrateOwnedDatabase(database, 'agent.flywheel', [{
    version: 1,
    name: 'flywheel-judge-baseline',
    up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_verdicts(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, turn_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        dimension TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('yes','no','unknown')),
        labels_json TEXT NOT NULL, evidence_excerpt TEXT NOT NULL, failure_class TEXT,
        judged_at INTEGER NOT NULL, model_calls INTEGER NOT NULL DEFAULT 0,
        UNIQUE(brand_id, turn_id, dimension))`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_brand ON flywheel_verdicts(brand_id, judged_at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_proposals(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, failure_class TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
        target_surface TEXT NOT NULL, target_ref TEXT, bullet TEXT NOT NULL,
        expected_effect TEXT NOT NULL, risk TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('proposed','reviewed','rejected')),
        bullet_hash TEXT NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER, review_note TEXT,
        UNIQUE(brand_id, bullet_hash))`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand ON flywheel_proposals(brand_id, state, created_at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_retrieval_observations(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, best_candidate_score REAL NOT NULL,
        match_threshold REAL NOT NULL, evidence_count INTEGER NOT NULL, observed_at INTEGER NOT NULL)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_obs_brand ON flywheel_retrieval_observations(brand_id, observed_at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_judge_runs(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, started_at INTEGER NOT NULL,
        judged INTEGER NOT NULL, model_calls INTEGER NOT NULL, failures INTEGER NOT NULL,
        proposals_created INTEGER NOT NULL, budget_exhausted INTEGER NOT NULL)`);
    },
  }, {
    version: 2,
    name: 'flywheel-apply-lessons',
    up: (db) => {
      // #458 slice 2: proposals gain the 'applied' state; SQLite cannot
      // widen a CHECK in place, so rebuild the table preserving every row.
      db.run(`CREATE TABLE flywheel_proposals_v2(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, failure_class TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
        target_surface TEXT NOT NULL, target_ref TEXT, bullet TEXT NOT NULL,
        expected_effect TEXT NOT NULL, risk TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('proposed','reviewed','rejected','applied')),
        bullet_hash TEXT NOT NULL, created_at INTEGER NOT NULL, reviewed_at INTEGER, review_note TEXT,
        UNIQUE(brand_id, bullet_hash))`);
      db.run(`INSERT INTO flywheel_proposals_v2(id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at,reviewed_at,review_note)
        SELECT id,brand_id,failure_class,scope,target_surface,target_ref,bullet,expected_effect,risk,evidence_turn_ids_json,state,bullet_hash,created_at,reviewed_at,review_note FROM flywheel_proposals`);
      db.run('DROP TABLE flywheel_proposals');
      db.run('ALTER TABLE flywheel_proposals_v2 RENAME TO flywheel_proposals');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_proposals_brand ON flywheel_proposals(brand_id, state, created_at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_lessons(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL,
        failure_class TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
        target_surface TEXT NOT NULL,
        mechanism TEXT NOT NULL CHECK(mechanism IN ('prompt_version','workbook_rule','knowledge_entry')),
        bullet TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','reverted','superseded')),
        applied_by TEXT NOT NULL, applied_at INTEGER NOT NULL, review_by INTEGER NOT NULL,
        prompt_version_id TEXT, previous_version_id TEXT, workbook_rule TEXT, knowledge_source_id TEXT,
        baseline_judged INTEGER NOT NULL DEFAULT 0, baseline_failures INTEGER NOT NULL DEFAULT 0,
        gate_json TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
        regression_suspected_at INTEGER, review_due_at INTEGER, reverted_at INTEGER, reverted_by TEXT)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_brand ON flywheel_lessons(brand_id, state, applied_at)');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_proposal ON flywheel_lessons(proposal_id)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_lesson_audit(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL, lesson_id TEXT,
        action TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_audit_proposal ON flywheel_lesson_audit(proposal_id, at)');
    },
  }, {
    version: 3,
    name: 'flywheel-router-traces',
    up: (db) => {
      // #458 slice 3: router accounting, stage/handoff producers, grounding
      // traces, router-preference lessons. Verdicts gain the inbound join
      // key; lessons gain the router_preference mechanism (table rebuild
      // widens the mechanism CHECK, preserving every row).
      db.run('ALTER TABLE flywheel_verdicts ADD COLUMN inbound_message_id TEXT');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_verdicts_inbound ON flywheel_verdicts(brand_id, inbound_message_id)');
      db.run(`CREATE TABLE flywheel_lessons_v3(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, proposal_id TEXT NOT NULL,
        failure_class TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('brand','agent')),
        target_surface TEXT NOT NULL,
        mechanism TEXT NOT NULL CHECK(mechanism IN ('prompt_version','workbook_rule','knowledge_entry','router_preference')),
        bullet TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','reverted','superseded')),
        applied_by TEXT NOT NULL, applied_at INTEGER NOT NULL, review_by INTEGER NOT NULL,
        prompt_version_id TEXT, previous_version_id TEXT, workbook_rule TEXT, knowledge_source_id TEXT,
        router_preference_json TEXT,
        baseline_judged INTEGER NOT NULL DEFAULT 0, baseline_failures INTEGER NOT NULL DEFAULT 0,
        gate_json TEXT NOT NULL, evidence_turn_ids_json TEXT NOT NULL,
        regression_suspected_at INTEGER, review_due_at INTEGER, reverted_at INTEGER, reverted_by TEXT)`);
      db.run(`INSERT INTO flywheel_lessons_v3(id,brand_id,proposal_id,failure_class,scope,target_surface,mechanism,bullet,state,applied_by,applied_at,review_by,prompt_version_id,previous_version_id,workbook_rule,knowledge_source_id,baseline_judged,baseline_failures,gate_json,evidence_turn_ids_json,regression_suspected_at,review_due_at,reverted_at,reverted_by)
        SELECT id,brand_id,proposal_id,failure_class,scope,target_surface,mechanism,bullet,state,applied_by,applied_at,review_by,prompt_version_id,previous_version_id,workbook_rule,knowledge_source_id,baseline_judged,baseline_failures,gate_json,evidence_turn_ids_json,regression_suspected_at,review_due_at,reverted_at,reverted_by FROM flywheel_lessons`);
      db.run('DROP TABLE flywheel_lessons');
      db.run('ALTER TABLE flywheel_lessons_v3 RENAME TO flywheel_lessons');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_brand ON flywheel_lessons(brand_id, state, applied_at)');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_lessons_proposal ON flywheel_lessons(proposal_id)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_route_records(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, inbound_message_id TEXT NOT NULL,
        chat_id TEXT NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('trivial','standard','complex')),
        role TEXT NOT NULL, selected_model TEXT NOT NULL, source TEXT NOT NULL,
        confidence REAL NOT NULL, router_latency_ms INTEGER NOT NULL, turn_latency_ms INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('matched','no_match','failed')),
        preference_applied INTEGER NOT NULL DEFAULT 0, decided_at INTEGER NOT NULL,
        UNIQUE(brand_id, inbound_message_id))`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_routes_brand ON flywheel_route_records(brand_id, decided_at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_turn_events(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('stage_transition','handoff_started')),
        from_stage TEXT, to_stage TEXT, source TEXT, inbound_message_id TEXT,
        reason TEXT, outcome TEXT, resolved_at INTEGER, at INTEGER NOT NULL)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_events_brand ON flywheel_turn_events(brand_id, kind, at)');
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_events_chat ON flywheel_turn_events(brand_id, chat_id, at)');
      db.run(`CREATE TABLE IF NOT EXISTS flywheel_grounding_traces(
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        inbound_message_id TEXT NOT NULL, reply_message_id TEXT,
        consult_state TEXT NOT NULL, consult_hits INTEGER NOT NULL, consult_truncated INTEGER NOT NULL DEFAULT 0,
        knowledge_source_ids_json TEXT NOT NULL, fact_refs_json TEXT NOT NULL,
        lesson_ids_json TEXT NOT NULL, prompt_version_id TEXT,
        reply_hash TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        UNIQUE(brand_id, inbound_message_id))`);
      db.run('CREATE INDEX IF NOT EXISTS idx_flywheel_traces_reply ON flywheel_grounding_traces(brand_id, reply_message_id)');
    },
  }]);
}


