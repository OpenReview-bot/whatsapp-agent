import type { Database } from 'bun:sqlite';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the proactive intelligence database (split out of
 * proactive-intelligence-store.ts for #270). The store runs it once when it opens.
 */
export function migrateProactiveIntelligenceSchema(database: Database): void {
  migrateOwnedDatabase(database, 'proactiveIntelligence', [
    {
      version: 1,
      name: 'proactive_intelligence_baseline',
      up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS proactive_commitments (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            contact_id TEXT NOT NULL,
            party TEXT NOT NULL,
            description TEXT NOT NULL,
            due_at INTEGER NOT NULL,
            due_inferred INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'open',
            source_message_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            fulfilled_at INTEGER
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_pcmt_brand_status_due ON proactive_commitments(brand_id, status, due_at)');
        db.run('CREATE INDEX IF NOT EXISTS idx_pcmt_chat_status ON proactive_commitments(brand_id, chat_id, status)');

        db.run(`
          CREATE TABLE IF NOT EXISTS proactive_opportunities (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            contact_id TEXT NOT NULL,
            source_ref TEXT NOT NULL,
            title TEXT NOT NULL,
            reason TEXT NOT NULL,
            suggested_message TEXT NOT NULL,
            estimated_value REAL NOT NULL DEFAULT 0,
            priority_score REAL NOT NULL DEFAULT 0,
            due_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            state TEXT NOT NULL DEFAULT 'detected',
            playbook_mode TEXT NOT NULL DEFAULT 'copilot',
            draft_id TEXT,
            variant_id TEXT,
            outcome_reason TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_popp_brand_state_due ON proactive_opportunities(brand_id, state, priority_score DESC, due_at ASC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_popp_contact_recent ON proactive_opportunities(brand_id, contact_id, updated_at)');

        db.run(`
          CREATE TABLE IF NOT EXISTS proactive_playbook_configs (
            brand_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'copilot',
            weekly_cap INTEGER NOT NULL DEFAULT 2,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (brand_id, kind)
          )
        `);

        db.run(`
          CREATE TABLE IF NOT EXISTS proactive_knowledge_gaps (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            topic TEXT NOT NULL,
            sample_question TEXT NOT NULL,
            occurrence_count INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'open',
            proposed_answer TEXT,
            last_seen_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_pgap_brand_status ON proactive_knowledge_gaps(brand_id, status, occurrence_count DESC)');

        db.run(`
          CREATE TABLE IF NOT EXISTS proactive_learning_stats (
            brand_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            variant_id TEXT NOT NULL,
            impressions INTEGER NOT NULL DEFAULT 0,
            replies INTEGER NOT NULL DEFAULT 0,
            conversions INTEGER NOT NULL DEFAULT 0,
            opt_outs INTEGER NOT NULL DEFAULT 0,
            owner_rejections INTEGER NOT NULL DEFAULT 0,
            alpha REAL NOT NULL DEFAULT 1,
            beta REAL NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (brand_id, kind, variant_id)
          )
        `);
      },
    },
  ]);
}


