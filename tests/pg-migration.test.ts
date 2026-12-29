import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PGlite } from '@electric-sql/pglite';
import { readSqlRow, readSqlRows } from '../src/persistence/postgres/sql-values';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/domain/db';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import {
  SQLITE_TABLES,
  inspectSqliteSources,
  importSqliteToPostgres,
  getImportFingerprint
} from '../src/persistence/postgres/sqlite-import';
import {
  getAllMigrationStatements,
  migratePostgres
} from '../src/persistence/postgres/migrate';

function fixture(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'wa-pg-migration-'));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
async function asyncFixture(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'wa-pg-migration-'));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

async function expectRejection(promise: Promise<unknown>, message: RegExp): Promise<void> {
  const error: unknown = await promise.catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty('message', expect.stringMatching(message));
}

describe('PostgreSQL migration contract', () => {
  test('covers every non-derived SQLite table across all seven source files', () => {
    expect(SQLITE_TABLES).toHaveLength(107);
    expect(new Set(SQLITE_TABLES.map(t => t.databaseFile)).size).toBe(7);
    expect(new Set(SQLITE_TABLES.map(t => t.table)).size).toBe(107);
    expect(SQLITE_TABLES.some(t => t.table === 'knowledge_fts')).toBe(false);
    const statements = getAllMigrationStatements();
    for (const table of SQLITE_TABLES) {
      expect(statements.some(s => s.includes(`CREATE TABLE IF NOT EXISTS wa_agent.${table.table} `))).toBe(true);
    }
    expect(statements.some(s => s.includes('CREATE INDEX') && s.includes('knowledge_chunks') && s.includes('GIN'))).toBe(true);
    expect(statements.some(s => s.includes('REVOKE ALL ON SCHEMA wa_agent FROM PUBLIC'))).toBe(true);
  });

  test('requires explicit brand ownership for legacy chat tables', () => {
    expect(SQLITE_TABLES.filter(t => t.addLegacyBrand).map(t => t.table).toSorted())
      .toEqual(['call_log', 'chats', 'claim_backfill_runs', 'claim_gate_traces', 'contact_dossiers', 'conversation_lifecycle_events', 'conversation_sla_notifications', 'conversation_sla_settings', 'conversation_sla_state', 'crm_custom_field_events', 'crm_custom_field_values', 'crm_custom_fields', 'crm_label_links', 'dossier_fact_audit', 'drafts', 'group_action_approvals', 'group_admin_audit', 'group_invite_audit', 'group_join_policies', 'group_join_requests', 'group_metadata', 'history_coverage', 'media_descriptors', 'message_edits', 'messages', 'meta_flow_submissions', 'meta_flow_sync_state', 'meta_flows', 'operator_notice_recipients', 'operator_notices', 'outbound_accounts', 'outbound_events', 'outbound_inbound_replies', 'outbound_pause', 'outbound_refusals', 'outbound_signals', 'poll_votes', 'polls', 'rule_traces', 'rule_windows', 'status_post_views', 'status_posts', 'webhook_archive', 'webhook_archive_contacts', 'whatsapp_verification']);
    fixture(root => {
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: '' })).toThrow(/brand/i);
    });
  });

  test('inspects source files read-only, retaining history and deterministic fingerprints', () => {
    fixture(root => {
      const data = join(root, 'data');
      mkdirSync(data);
      const store = new SqliteStore({dbPath: join(data, 'fable_whatsapp.db')});
      store.saveChat({id:'123@s.whatsapp.net',name:'أحمد',unreadCount:0,isGroup:false,agentMode:'autopilot'});
      store.saveMessage({id:'m-1',chatId:'123@s.whatsapp.net',sender:'123',text:'مرحبا',timestamp:1760000000000,isFromMe:false,type:'text'});
      store.close();
      // Exercise the importer against its historical source contract plus
      // the #454 receipts table, which the importer now carries.
      // Current SQLite also creates S01, WA-005, learning, WCF, broadcast, Meta template lifecycle, and enterprise memory tables, all deliberately
      // excluded from this legacy fixture so the fingerprint assertion stays valid.
      const historical = new Database(join(data, 'fable_whatsapp.db'));
      historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
      historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
      for (const name of [
        'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
        'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
        'learning_states', 'learning_reflections',
        'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
        'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
        'meta_templates', 'meta_template_sync_state',
        'memory_graph_versions', 'memory_exclusive_relations',
        'memory_relationships', 'memory_entities', 'enterprise_memories',
        'kg_edges', 'kg_entities', 'entity_aspects',
        'predictive_scores', 'chat_pre_resolved_context',
        'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
        'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
        'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
        'memory_embeddings',
        'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
      ]) {
        historical.run(`DROP TABLE IF EXISTS ${name}`);
      }
      historical.close();
      const first = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
      const second = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
      expect(first.tables.find(t => t.table === 'chats')?.count).toBe(1);
      expect(first.tables.find(t => t.table === 'messages')?.count).toBe(1);
      expect(first.sources.filter(s => s.exists)).toHaveLength(1);
      expect(first.tables.find(t => t.table === 'brand_sources')?.count).toBe(0);
      expect(first.tables.find(t => t.table === 'idempotency_receipts')?.count).toBe(0);
      expect(first.tables.find(t => t.table === 'chats')?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(getImportFingerprint(first)).toBe(getImportFingerprint(second));
      expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-2' })).not.toThrow();
      expect(getImportFingerprint(first)).not.toBe(getImportFingerprint(inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-2' })));
    });
  });

  test('imports a pre-lifecycle SQLite chat with defaults and an empty audit log', async () => {
    await asyncFixture(async root => {
      const sqlite = new Database(join(root, 'fable_whatsapp.db'));
      try {
        for (const spec of SQLITE_TABLES.filter(t => t.databaseFile === 'fable_whatsapp.db' && t.table !== 'conversation_lifecycle_events')) {
          const columns = spec.table === 'chats' ? spec.columns.slice(0, 10) : spec.columns;
          sqlite.run(`CREATE TABLE ${spec.table} (${columns.join(',')})`);
        }
        sqlite.run("INSERT INTO chats (id, name, unread_count, is_group, agent_mode) VALUES ('legacy', 'Legacy', 0, 0, 'human')");
        sqlite.run("INSERT INTO transport_health (id, state, state_changed_at) VALUES (1, 'disconnected', 7)");
      } finally {
        sqlite.close();
      }
      const pg = new PGlite();
      try {
        const result = await importSqliteToPostgres({
          dataDir: root, legacyBrand: 'legacy-shop', apply: true,
          client: { begin: cb => pg.transaction(tx => cb({ unsafe: async (sql, params) => readSqlRows((await tx.query(sql, params)).rows) })) },
        });
        expect(result.applied).toBe(true);
        expect(result.manifest.tables.find(t => t.table === 'conversation_lifecycle_events')?.count).toBe(0);
        const row = await pg.query('SELECT id, brand_id, conversation_status, reopen_count, lifecycle_version FROM wa_agent.chats');
        expect(row.rows).toEqual([{ id: 'legacy', brand_id: 'legacy-shop', conversation_status: 'open', reopen_count: 0, lifecycle_version: 0 }]);
        expect((await pg.query('SELECT id, state FROM wa_agent.transport_health')).rows).toEqual([{ id: 1, state: 'disconnected' }]);
        const partial = new Database(join(root, 'fable_whatsapp.db'));
        try {
          partial.run("ALTER TABLE chats ADD COLUMN conversation_status TEXT NOT NULL DEFAULT 'open'");
        } finally {
          partial.close();
        }
        expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'legacy-shop' })).toThrow(/Missing expected SQLite table .*conversation_lifecycle_events/);
      } finally {
        await pg.close();
      }
    });
  });

  test('refuses WCF fold tables until they are included in a complete PostgreSQL import', () => {
    fixture(root => {
      const store = new SqliteStore({ dbPath: join(root, 'fable_whatsapp.db') });
      store.close();
      const db = new Database(join(root, 'fable_whatsapp.db'));
      for (const name of [
        'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
        'learning_states', 'learning_reflections'
      ]) db.run(`DROP TABLE ${name}`);
      db.close();
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'brand-a' }))
        .toThrow(/unaccounted.*conversation_fold_messages.*conversation_fold_sources.*conversation_folds/i);
    });
  });

  test('fails if an existing database is missing an expected table', () => {
    fixture(root => {
      const db = new Database(join(root, 'fable_whatsapp.db'));
      db.run('CREATE TABLE chats(id TEXT PRIMARY KEY)');
      db.close();
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'business' })).toThrow(/messages|missing/i);
    });
  });

  test('refuses an S01 delivery ledger omitted from the import contract before any PostgreSQL write', async () => {
    await asyncFixture(async root => {
      const store = new SqliteStore({ dbPath: join(root, 'fable_whatsapp.db') });
      store.close();
      const db = new Database(join(root, 'fable_whatsapp.db'), { readonly: true });
      const names = new Set(db.query("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => readSqlRow(row).name));
      db.close();
      expect(['send_intents', 'send_attempts', 'send_intent_events'].every(name => names.has(name))).toBe(true);
      let postgresTouched = false;
      await expectRejection(importSqliteToPostgres({
        dataDir: root, legacyBrand: 'brand-a', apply: true,
        client: { begin: async () => { postgresTouched = true; throw new Error('PG should remain untouched'); } }
      }), /unaccounted|send_intents|send_attempts|send_intent_events/i);
      expect(postgresTouched).toBe(false);
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'brand-a' }))
        .toThrow(/unaccounted|send_intents/i);
    });
  });

  test.each(['memory_graph_versions', 'memory_exclusive_relations'])('rejects unsupported durable graph table %s before any PostgreSQL writes', async (table) => {
    await asyncFixture(async root => {
      const path = join(root, 'fable_whatsapp.db');
      const store = new SqliteStore({ dbPath: path });
      store.close();
      const db = new Database(path);
      try {
        // Keep the exact legacy importer schema plus the one unsupported graph table.
        db.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
        db.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
        const supported = new Set(SQLITE_TABLES.filter(spec => spec.databaseFile === 'fable_whatsapp.db').map(spec => spec.table));
        const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
        for (const raw of tables) {
          const name = readSqlRow(raw).name;
          if (typeof name === 'string' && name !== table && !supported.has(name)) {
            if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('Unexpected fixture table name');
            db.run(`DROP TABLE IF EXISTS ${name}`);
          }
        }
        expect(db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)).toEqual({ name: table });
      } finally { db.close(); }
      let postgresTouched = false;
      await expectRejection(importSqliteToPostgres({
        dataDir: root, legacyBrand: 'brand-a', apply: true,
        client: { begin: async () => { postgresTouched = true; throw new Error('PG should remain untouched'); } }
      }), new RegExp('Unaccounted SQLite tables.*' + table));
      expect(postgresTouched).toBe(false);
    });
  });

  test('also rejects unmigrated learning tables even without S01 delivery tables', () => {
    fixture(root => {
      const store = new SqliteStore({ dbPath: join(root, 'fable_whatsapp.db') });
      store.close();
      const db = new Database(join(root, 'fable_whatsapp.db'));
      for (const name of ['send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents']) {
        db.run(`DROP TABLE ${name}`);
      }
      db.close();
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'brand-a' }))
        .toThrow(/unaccounted.*learning_reflections.*learning_states/i);
    });
  });

  test('accepts derived FTS5 search tables while checking durable knowledge rows', () => {
    fixture(root => {
      const store = new BrandKnowledgeStore({ dbPath: join(root, 'agent-knowledge.sqlite') });
      store.close();
      const manifest = inspectSqliteSources({ dataDir: root, legacyBrand: 'brand-a' });
      expect(manifest.sources.find(source => source.file === 'agent-knowledge.sqlite')?.exists).toBe(true);
      expect(manifest.tables.filter(row => row.table.startsWith('knowledge_fts'))).toHaveLength(0);
    });
  });

  test('rejects unaccounted new SQLite database files before calculating import success', () => {
    fixture(root => {
      const known = new Database(join(root, 'agent-quality.sqlite'));
      known.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
      known.close();
      new Database(join(root, 'agent-working-context.sqlite')).close();
      expect(() => inspectSqliteSources({ dataDir: root, legacyBrand: 'brand-a' }))
        .toThrow(/unaccounted.*agent-working-context/i);
    });
  });

  test('dry-run does not create PostgreSQL connection or modify SQLite', async () => {
    await asyncFixture(async root => {
      const db = new Database(join(root, 'agent-quality.sqlite'));
      db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
      db.query('INSERT INTO agent_evaluations VALUES (?,?,?,?,?,?,?,?)').run('brand-x','s1','returns',0,1,null,'hash',1760000000000);
      db.close();
      const result = await importSqliteToPostgres({ dataDir: root, legacyBrand: 'brand-x', apply: false });
      expect(result.applied).toBe(false);
      expect(result.manifest.tables.find(t => t.table === 'agent_evaluations')?.count).toBe(1);
    });
  });

  test('rejects an invalid migration version instead of treating the schema as uninitialized', async () => {
    const executed: string[] = [];
    const error: unknown = await migratePostgres({
      begin: callback => callback({
        unsafe: async statement => {
          executed.push(statement);
          return statement.startsWith('SELECT version') ? [{ version: 'invalid' }] : [];
        }
      })
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'Invalid PostgreSQL version');
    expect(executed.some(statement => statement.startsWith('INSERT INTO wa_agent.schema_migrations'))).toBe(false);
  });

  test('migration lock and version ledger are executed inside transaction', async () => {
    const sql: string[] = [];
    const client = {
      begin: async <T>(callback: (tx: {unsafe: (statement:string, params?:unknown[])=>Promise<Record<string,unknown>[]>})=>Promise<T>):Promise<T> => {
        return callback({unsafe: async statement => {
          sql.push(statement);
          if (statement.includes('SELECT version FROM wa_agent.schema_migrations')) return [];
          return [];
        }});
      }
    };
    await migratePostgres(client);
    expect(sql[0]).toContain('pg_advisory_xact_lock');
    expect(sql.some(s => s.includes('INSERT INTO wa_agent.schema_migrations'))).toBe(true);
    expect(sql.some(s => s.includes('CREATE TABLE IF NOT EXISTS wa_agent.messages'))).toBe(true);
  });
});

class FakePg {
  tables = new Map<string, Record<string, unknown>[]>();
  schemaVersion = 0;
  importFingerprints: string[] = [];
  executed: string[] = [];
  corruptImport = false;
  wireBigintsAsText = false;
  omitCountRow = false;
  async begin<T>(callback: (tx: {unsafe: (sql:string,params?:unknown[])=>Promise<Record<string,unknown>[]>})=>Promise<T>): Promise<T> {
    const staged = new Map([...this.tables].map(([name, rows]) => [name, rows.map(row => ({...row}))]));
    let version = this.schemaVersion;
    const imports = [...this.importFingerprints];
    const transaction = {
      unsafe: async (sql:string, params:unknown[] = []):Promise<Record<string,unknown>[]> => {
        this.executed.push(sql);
        if (sql.includes('SELECT version FROM wa_agent.schema_migrations')) return version ? [{version}] : [];
        if (sql.startsWith('INSERT INTO wa_agent.schema_migrations')) {version=1;return [];}
        if (sql.startsWith('SELECT fingerprint FROM wa_agent.data_imports')) return imports.map(fingerprint=>({fingerprint}));
        const count=sql.match(/^SELECT COUNT\(\*\) AS count FROM wa_agent\."?([a-z_]+)"?$/);
        if (count?.[1]) return this.omitCountRow ? [] : [{count:(staged.get(count[1])??[]).length}];
        const insert=sql.match(/^INSERT INTO wa_agent\."?([a-z_]+)"? \(([^)]+)\) VALUES /);
        if (insert?.[1] && insert[2]) {
          const tableName = insert[1];
          const cols=insert[2].split(',').map(s=>s.trim().replaceAll('"',''));
          const rows=staged.get(tableName)??[];
          for(let offset=0;offset<params.length;offset+=cols.length) {
            const row=Object.fromEntries(cols.map((name,i)=>[name,params[offset+i]]));
            if(this.corruptImport && tableName==='agent_evaluations')row.intent='wrong';
            rows.push(row);
          }
          staged.set(tableName,rows);
          return [];
        }
        const select=sql.match(/^SELECT .+ FROM wa_agent\."?([a-z_]+)"? (?:WHERE .+ )?ORDER BY .+ LIMIT \$\d+$/);
        if (select?.[1]) {
          const tableName = select[1];
          const spec=SQLITE_TABLES.find(t=>t.table===tableName);
          if (!spec) throw new Error(`Unknown table ${tableName}`);
          const keys=spec.addLegacyBrand ? ['brand_id',...spec.primaryKey] : [...spec.primaryKey];
          const compare=(left:Record<string,unknown>,right:unknown[]) => {
            for(let i=0;i<keys.length;i++) {
              const key = keys[i];
              if (!key) continue;
              const a=left[key], b=right[i];
              const delta=typeof a==='number' && typeof b==='number' ? a-b : String(a).localeCompare(String(b),'en');
              if(delta !== 0)return delta;
            }
            return 0;
          };
          const rows=(staged.get(tableName)??[]).toSorted((a,b)=>compare(a,keys.map(k=>b[k])));
          const cursor=params.length > 1 ? params.slice(0,-1) : undefined;
          const page=cursor ? rows.filter(row=>compare(row,cursor)>0) : rows;
          return page.slice(0,Number(params[params.length-1])).map(row => {
            if (!this.wireBigintsAsText) return row;
            return Object.fromEntries(Object.entries(row).map(([key,value]) =>
              [key, key === 'created_at' && typeof value === 'number' ? String(value) : value]));
          });
        }
        if (sql.startsWith('INSERT INTO wa_agent.data_imports')) {imports.push(String(params[0]));return [];}
        return [];
      }
    };
    const result=await callback(transaction);
    this.tables=staged;
    this.schemaVersion=version;
    this.importFingerprints=imports;
    return result;
  }
}

test('offline import verifies all 41 tables and records a single successful fingerprint', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'agent-quality.sqlite'));
    db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
    db.query('INSERT INTO agent_evaluations VALUES (?,?,?,?,?,?,?,?)').run('store-1','sc-1','shipping',1,1,null,'qhash',1760000000000);
    db.close();
    const pg = new FakePg();
    pg.wireBigintsAsText = true;
    const result=await importSqliteToPostgres({dataDir:root,legacyBrand:'store-1',apply:true,client:pg});
    expect(result.applied).toBe(true);
    expect(pg.schemaVersion).toBe(1);
    expect(pg.tables.get('agent_evaluations')?.[0]?.intent).toBe('shipping');
    expect(pg.importFingerprints).toEqual([result.fingerprint]);
    expect(pg.tables.size).toBe(1);
    expect(pg.executed.some(sql => /OFFSET/i.test(sql))).toBe(false);
    await expectRejection(importSqliteToPostgres({dataDir:root,legacyBrand:'store-1',apply:true,client:pg}), /already contains/i);
  });
});

test('offline import carries the call log so call history survives cutover (#500)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveChat({ id: '123@s.whatsapp.net', name: 'Caller', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    store.getCallLogStore().recordEvent({
      callId: 'call-pg-1', chatId: '123@s.whatsapp.net', callerJid: '123@s.whatsapp.net',
      isVideo: true, isGroup: false, status: 'timeout', timestamp: 1760000000000,
    });
    store.close();
    // Same historical-fixture trimming as the read-only inspection test: the
    // importer accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const calls = pg.tables.get('call_log') ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.call_id).toBe('call-pg-1');
    expect(calls[0]?.status).toBe('timeout');
    expect(calls[0]?.brand_id).toBe('shop-1');
  });
});

test('offline import carries the verification cache so proven verdicts survive cutover (#493)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.getWhatsAppVerificationStore().upsertResult({
      phoneDigits: '201000000002', chatId: '201000000002@s.whatsapp.net', status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: 1760000000000, expiresAt: 1760604800000,
    });
    store.close();
    // Same historical-fixture trimming as the call-log import test: the
    // importer accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const rows = pg.tables.get('whatsapp_verification') ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.phone_digits).toBe('201000000002');
    expect(rows[0]?.status).toBe('not_on_whatsapp');
    expect(rows[0]?.brand_id).toBe('shop-1');
  });
});

test('a pre-#493 source without a verification cache imports as empty, but a recorded version without the table fails (#493)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    // Same historical-fixture trimming as the call-log import test: the
    // importer accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    // Damage: the whatsapp.verification version is recorded but its table is gone.
    const damaged = new Database(join(data, 'fable_whatsapp.db'));
    damaged.run('DROP TABLE whatsapp_verification');
    damaged.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#493 source has neither the table nor the version record.
    const preVerification = new Database(join(data, 'fable_whatsapp.db'));
    preVerification.run("DELETE FROM schema_migrations WHERE store = 'whatsapp.verification'");
    preVerification.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'whatsapp_verification')?.count).toBe(0);
  });
});

test('offline import carries Chatwoot bridge state so mirror mappings survive cutover (#504)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveChat({ id: '123@s.whatsapp.net', name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const bridge = store.getChatwootStore();
    bridge.saveSettings({ enabled: true, baseUrl: 'https://chatwoot.example.test', accountId: 1, inboxId: 2 }, 1760000000000);
    bridge.upsertMapping('123@s.whatsapp.net', { contactId: 41, conversationId: 77, lastStatus: 'open' }, 1760000000000);
    bridge.recordMessageMapping('wa-1', 9001, '123@s.whatsapp.net', 'mirror', 1760000000000);
    // #504 depth: staged media + sync audit + sync state ride the cutover.
    bridge.stageMedia({
      chatId: '123@s.whatsapp.net', waMessageId: 'wa-2', kind: 'image', mimeType: 'image/png',
      fileName: 'photo.png', bytes: Buffer.from([137, 80, 78, 71]),
    }, 1760000000000);
    bridge.recordAudit({ chatId: '123@s.whatsapp.net', kind: 'labels', origin: 'whatsapp', detail: 'applied:1' }, 1760000000000);
    bridge.upsertMapping('123@s.whatsapp.net', { labels: ['vip'], labelsOrigin: 'whatsapp', assigneeLocal: 'owner', assigneeOrigin: 'whatsapp' }, 1760000000000);
    bridge.enqueueOutbox({
      idempotencyKey: 'chatwoot:incoming:123@s.whatsapp.net:wa-2', event: 'message.received',
      chatId: '123@s.whatsapp.net', payload: { kind: 'incoming', text: 'pending mirror' },
    }, 1760000000000);
    store.close();
    // Same historical-fixture trimming as the read-only inspection test: the
    // importer accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const mappings = pg.tables.get('chatwoot_mappings') ?? [];
    expect(mappings).toHaveLength(1);
    expect(mappings[0]?.conversation_id).toBe(77);
    const outbox = pg.tables.get('chatwoot_outbox') ?? [];
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.idempotency_key).toBe('chatwoot:incoming:123@s.whatsapp.net:wa-2');
    const messageMap = pg.tables.get('chatwoot_message_map') ?? [];
    expect(messageMap).toHaveLength(1);
    expect(messageMap[0]?.chatwoot_message_id).toBe(9001);
    expect(mappings[0]?.labels_json).toBe('["vip"]');
    expect(mappings[0]?.assignee_local).toBe('owner');
    const staged = pg.tables.get('chatwoot_media_stage') ?? [];
    expect(staged).toHaveLength(1);
    expect(staged[0]?.file_name).toBe('photo.png');
    const stagedBytes = staged[0]?.bytes;
    expect(stagedBytes instanceof Uint8Array ? Buffer.from(stagedBytes) : null).toEqual(Buffer.from([137, 80, 78, 71]));
    const audit = pg.tables.get('chatwoot_sync_audit') ?? [];
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toBe('applied:1');
  });
});

test('offline import carries the agenda so bookings survive cutover (#461)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveChat({ id: '201234567890@s.whatsapp.net', name: 'Booker', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const agenda = store.createOwnerAgenda('shop-1', () => true);
    // Next Monday 08:00 UTC, computed from the wall clock: a fixed date
    // would put the 09:00 hold in the past once that day arrives.
    const now = new Date();
    const monday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + ((8 - now.getUTCDay()) % 7 || 7), 8);
    expect(agenda.configure({
      serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
      weekly: { 1: [{ start: '09:00', end: '12:00' }] }, exceptions: [],
      slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minLeadMin: 0, horizonDays: 7,
    })).toBe(true);
    expect(agenda.configureCalendar({
      providerId: 'p1', kind: 'google', calendarId: 'owner@example.com', tokenEnv: 'WA_CAL_TOKEN', writeEnabled: true,
    })).toBe(true);
    const held = agenda.hold({ serviceId: 'consult', providerId: 'p1', contactId: '201234567890@s.whatsapp.net', startMs: monday + 3_600_000 });
    if (!held) throw new Error('expected hold');
    expect(agenda.confirm(held.id)?.status).toBe('confirmed');
    expect(agenda.joinWaitlist({
      serviceId: 'consult', providerId: 'p1', contactId: '201234567890@s.whatsapp.net',
      earliestMs: monday, latestMs: monday + 7_200_000, urgency: 1, consent: true,
    })?.status).toBe('waiting');
    // p1 carries the Google binding (its verified read goes stale without a
    // provider), so the offer rides a second, unbound provider schedule.
    expect(agenda.configure({
      serviceId: 'consult', providerId: 'p2', durationMin: 30, timeZone: 'UTC',
      weekly: { 1: [{ start: '09:00', end: '12:00' }] }, exceptions: [],
      slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minLeadMin: 0, horizonDays: 7,
    })).toBe(true);
    const offered = await agenda.offerBookingSlots({
      chatId: '201234567890@s.whatsapp.net', serviceId: 'consult', providerId: 'p2',
    });
    expect(offered.status).toBe('offered');
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const reservations = pg.tables.get('agenda_reservations') ?? [];
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.id).toBe(held.id);
    expect(reservations[0]?.status).toBe('confirmed');
    expect(pg.tables.get('agenda_calendar_bindings')?.[0]?.token_env).toBe('WA_CAL_TOKEN');
    expect(pg.tables.get('agenda_waitlist')).toHaveLength(1);
    expect(pg.tables.get('agenda_owner_schedules')).toHaveLength(2);
    const offers = pg.tables.get('agenda_booking_offers') ?? [];
    expect(offers).toHaveLength(1);
    expect(offers[0]?.state).toBe('offered');
    expect(offers[0]?.chat_id).toBe('201234567890@s.whatsapp.net');
  });
});

test('a pre-#500 source without a call log imports as empty, but a recorded version without the table fails (#500)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: the calls.log version is recorded but its table is gone.
    historical.run('DROP TABLE call_log');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#500 source has neither the table nor the version record.
    const preCall = new Database(join(data, 'fable_whatsapp.db'));
    preCall.run("DELETE FROM schema_migrations WHERE store = 'calls.log'");
    preCall.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'call_log')?.count).toBe(0);
  });
});

test('offline import carries the edit/delete audit trail so corrections survive cutover (#495)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveMessage({
      id: 'm-pg-1', chatId: '201@s.whatsapp.net', sender: '201@s.whatsapp.net',
      text: 'first wording', timestamp: 1_760_000_000_000, isFromMe: false, type: 'text',
    });
    store.applyMessageEdit('201@s.whatsapp.net', 'm-pg-1', {
      text: 'corrected wording', editedAt: 1_760_000_060_000, actor: '201@s.whatsapp.net',
    });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents',
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const edits = pg.tables.get('message_edits') ?? [];
    expect(edits).toHaveLength(1);
    expect(edits[0]?.kind).toBe('edit');
    expect(edits[0]?.previous_text).toBe('first wording');
    expect(edits[0]?.brand_id).toBe('shop-1');
    const messages = pg.tables.get('messages') ?? [];
    expect(messages[0]?.text).toBe('corrected wording');
    expect(messages[0]?.edit_count).toBe(1);
  });
});

test('offline import carries the outbound budget so windows and pause survive cutover (#257)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveChat({ id: '123@s.whatsapp.net', name: 'Lead', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const budget = store.getOutboundBudgetStore();
    budget.recordDispatch({ accountKey: 'baileys:default', intentKey: 'intent-pg-1', chatId: '123@s.whatsapp.net', sendClass: 'initiated', now: 1760000000000 });
    budget.setPause('baileys:default', 'opt_out_spike', 'auto', 1760000060000);
    store.close();
    // Same historical-fixture trimming as the call-log test: the importer
    // accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const events = pg.tables.get('outbound_events') ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]?.intent_key).toBe('intent-pg-1');
    expect(events[0]?.brand_id).toBe('shop-1');
    const pauses = pg.tables.get('outbound_pause') ?? [];
    expect(pauses).toHaveLength(1);
    expect(pauses[0]?.reason).toBe('opt_out_spike');
    const accounts = pg.tables.get('outbound_accounts') ?? [];
    expect(accounts[0]?.first_seen_at).toBe(1760000000000);
  });
});

test('a pre-#495 source without the audit table imports as empty, but version 8 without it fails (#495)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents',
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: memory.core version 9+ is recorded but its audit table is gone.
    historical.run('DROP TABLE message_edits');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#495 source records version 8 and has no audit table.
    const pre495 = new Database(join(data, 'fable_whatsapp.db'));
    pre495.run("DELETE FROM schema_migrations WHERE store = 'memory.core' AND version >= 9");
    pre495.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'message_edits')?.count).toBe(0);
  });
});

test('a pre-#625 source without dossier provenance imports as empty, but a recorded version without the table fails (#625)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: memory.core v19 is recorded but the audit table is gone.
    historical.run('DROP TABLE dossier_fact_audit');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#625 source records memory.core below version 19.
    const preDossier = new Database(join(data, 'fable_whatsapp.db'));
    preDossier.run("DELETE FROM schema_migrations WHERE store = 'memory.core' AND version >= 19");
    preDossier.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'dossier_fact_audit')?.count).toBe(0);
  });
});

test('offline import carries Status posts and view receipts so history survives cutover (#499)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    const statusStore = store.getStatusStore();
    const post = statusStore.create({
      kind: 'text', text: 'Weekend offer', audienceFilter: { stages: ['customer'] },
      scheduledAt: 1760000000000, createdBy: 'owner',
    }, 1760000000000);
    statusStore.claim(post.id, 'pg-test', 1760000000000);
    statusStore.markPosted(post.id, 'status-native-1', 1, 1760000001000);
    statusStore.recordReceipt('status-native-1', '201@s.whatsapp.net', 'viewed', 1760003600000);
    store.close();
    // Same historical-fixture trimming as the call-log test: the importer
    // accounts only for its contracted tables.
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const posts = pg.tables.get('status_posts') ?? [];
    expect(posts).toHaveLength(1);
    expect(posts[0]?.id).toBe(post.id);
    expect(posts[0]?.brand_id).toBe('shop-1');
    const views = pg.tables.get('status_post_views') ?? [];
    expect(views).toHaveLength(1);
    expect(views[0]?.viewer_jid).toBe('201@s.whatsapp.net');
  });
});

test('offline import carries native polls, votes and poll drafts so tallies survive cutover (#497)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.saveChat({ id: '123@s.whatsapp.net', name: 'Voter', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
    const pollStore = store.getPollStore();
    pollStore.registerPoll({
      chatId: '123@s.whatsapp.net', pollMessageId: 'poll-pg-1', creatorJid: '123@s.whatsapp.net',
      payload: { question: 'Which size?', options: ['S', 'M'], selectableCount: 1 },
      messageSecret: new Uint8Array(32).fill(7), source: 'outbound', createdAt: 1760000000000,
    });
    pollStore.recordVote({
      chatId: '123@s.whatsapp.net', pollMessageId: 'poll-pg-1', voterJid: '456@s.whatsapp.net',
      selectedIndexes: [1], votedAtMs: 1760000001000, nowMs: 1760000001000,
    });
    store.saveDraft({
      id: 'draft-pg-1', chatId: '123@s.whatsapp.net', incomingMessageId: 'in-pg-1', incomingText: 'sizes?',
      proposedReply: 'Which size?', reasoning: 'poll draft', confidence: 0.9, status: 'pending',
      createdAt: 1760000002000, poll: { question: 'Which size?', options: ['S', 'M'], selectableCount: 1 },
    });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const polls = pg.tables.get('polls') ?? [];
    expect(polls).toHaveLength(1);
    expect(polls[0]?.poll_message_id).toBe('poll-pg-1');
    expect(polls[0]?.brand_id).toBe('shop-1');
    expect(polls[0]?.message_secret_b64).toBe(Buffer.from(new Uint8Array(32).fill(7)).toString('base64'));
    const votes = pg.tables.get('poll_votes') ?? [];
    expect(votes).toHaveLength(1);
    expect(votes[0]?.voter_jid).toBe('456@s.whatsapp.net');
    expect(votes[0]?.selected_json).toBe('[1]');
    const drafts = pg.tables.get('drafts') ?? [];
    expect(drafts[0]?.poll_json).toContain('Which size?');
  });
});

test('offline import carries operator notices and per-person read state (#925)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    const notices = store.getNoticeStore();
    const { notice } = notices.raise({
      key: 'sla:breach-3:2026-12-27', kind: 'sla', severity: 'warning',
      title: 'SLA breach', responsible: 'owner', subscribers: ['ops-lead'],
      now: 1760000000000,
    });
    notices.markRead('owner', notice.id, 1760000001000);
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const carried = pg.tables.get('operator_notices') ?? [];
    expect(carried).toHaveLength(1);
    expect(carried[0]?.dedup_key).toBe('sla:breach-3:2026-12-27');
    expect(carried[0]?.brand_id).toBe('shop-1');
    const recipients = pg.tables.get('operator_notice_recipients') ?? [];
    expect(recipients).toHaveLength(2);
    expect(recipients.find(row => row.person_id === 'owner')?.read_at).toBe(1760000001000);
    expect(recipients.find(row => row.person_id === 'ops-lead')?.read_at).toBeNull();
  });
});

test('offline import carries label links so label identity survives cutover (#502)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.run(
      "INSERT INTO crm_label_links(brand_id, label_id, tag_id, label_name, tag_name, updated_at) VALUES('shop-1', '7', 'tag-vip', 'VIP', 'VIP', 1700000000000)",
    );
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const links = pg.tables.get('crm_label_links') ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]?.label_id).toBe('7');
    expect(links[0]?.tag_name).toBe('VIP');
    expect(links[0]?.brand_id).toBe('shop-1');
  });
});

test('offline import carries custom fields, values and events so typed contact data survives cutover (#924)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    historical.run(
      "INSERT INTO crm_custom_fields(id, brand_id, key, label, type, help_text, required, options_json, position, archived_at, created_at, updated_at) VALUES('field-1', 'shop-1', 'plate', 'Plate', 'text', NULL, 1, '[]', 0, NULL, 1700000000000, 1700000000000)",
    );
    historical.run(
      "INSERT INTO crm_custom_field_values(brand_id, chat_id, field_id, value_json, updated_at) VALUES('shop-1', '201001112233@s.whatsapp.net', 'field-1', '\"ABC-1\"', 1700000000000)",
    );
    historical.run(
      "INSERT INTO crm_custom_field_events(id, brand_id, chat_id, field_id, field_key, before_json, after_json, actor, created_at) VALUES('event-1', 'shop-1', '201001112233@s.whatsapp.net', 'field-1', 'plate', 'null', '\"ABC-1\"', 'owner', 1700000000000)",
    );
    historical.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const fields = pg.tables.get('crm_custom_fields') ?? [];
    expect(fields).toHaveLength(1);
    expect(fields[0]?.key).toBe('plate');
    expect(fields[0]?.brand_id).toBe('shop-1');
    const values = pg.tables.get('crm_custom_field_values') ?? [];
    expect(values).toHaveLength(1);
    expect(values[0]?.value_json).toBe('"ABC-1"');
    const events = pg.tables.get('crm_custom_field_events') ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]?.field_key).toBe('plate');
  });
});

test('a pre-#257 source without outbound tables imports as empty, but a recorded version without the tables fails (#257)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: the outbound-budget version is recorded but its tables are gone.
    for (const name of ['outbound_accounts', 'outbound_events', 'outbound_signals', 'outbound_inbound_replies', 'outbound_pause', 'outbound_refusals']) {
      historical.run(`DROP TABLE ${name}`);
    }
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#257 source has neither the tables nor the version record.
    const preBudget = new Database(join(data, 'fable_whatsapp.db'));
    preBudget.run("DELETE FROM schema_migrations WHERE store = 'memory.outbound_budget'");
    preBudget.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'outbound_events')?.count).toBe(0);
  });
});

test('a pre-#499 source without Status tables imports as empty, but a recorded version without the tables fails (#499)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: the memory.status_posts version is recorded but its tables are gone.
    historical.run('DROP TABLE status_post_views');
    historical.run('DROP TABLE status_posts');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#499 source has neither the tables nor the version record.
    const preStatus = new Database(join(data, 'fable_whatsapp.db'));
    preStatus.run("DELETE FROM schema_migrations WHERE store = 'memory.status_posts'");
    preStatus.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'status_posts')?.count).toBe(0);
    expect(manifest.tables.find(t => t.table === 'status_post_views')?.count).toBe(0);
  });
});

test('a pre-#497 source without poll tables imports as empty, but a recorded version without the tables fails (#497)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: the memory.polls version is recorded but its tables are gone.
    historical.run('DROP TABLE poll_votes');
    historical.run('DROP TABLE polls');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#497 source has neither the tables nor the version record.
    const prePoll = new Database(join(data, 'fable_whatsapp.db'));
    prePoll.run("DELETE FROM schema_migrations WHERE store = 'memory.polls'");
    prePoll.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'polls')?.count).toBe(0);
    expect(manifest.tables.find(t => t.table === 'poll_votes')?.count).toBe(0);
  });
});

test('a pre-#502 source without label links imports as empty, but crm v4 without the table fails (#502)', () => {
  fixture(root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    const historical = new Database(join(data, 'fable_whatsapp.db'));
    historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
    historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
    for (const name of [
      'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
      'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
      'learning_states', 'learning_reflections',
      'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
      'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
      'meta_templates', 'meta_template_sync_state',
      'memory_graph_versions', 'memory_exclusive_relations',
      'memory_relationships', 'memory_entities', 'enterprise_memories',
      'kg_edges', 'kg_entities', 'entity_aspects',
      'predictive_scores', 'chat_pre_resolved_context',
      'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
      'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
      'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
      'memory_embeddings',
      'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
        'ai_usage_records', 'budget_policies', 'budget_incidents'
    ]) {
      historical.run(`DROP TABLE IF EXISTS ${name}`);
    }
    // Damage: crm v4 is recorded but its label-links table is gone.
    historical.run('DROP TABLE crm_label_links');
    historical.close();
    expect(() => inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' })).toThrow(/Missing expected SQLite table/);
    // A genuine pre-#502 source records crm below version 4.
    const preLabel = new Database(join(data, 'fable_whatsapp.db'));
    preLabel.run("DELETE FROM schema_migrations WHERE store = 'crm' AND version >= 4");
    preLabel.close();
    const manifest = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(manifest.tables.find(t => t.table === 'crm_label_links')?.count).toBe(0);
  });
});

test('offline import carries idempotency receipts so the replay window survives cutover (#454)', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'fable_whatsapp.db'));
    db.run("CREATE TABLE chats(id TEXT,name TEXT,phone_number TEXT,unread_count INTEGER,last_message TEXT,last_timestamp INTEGER,is_group INTEGER,agent_mode TEXT,avatar_url TEXT,group_policy TEXT,conversation_status TEXT DEFAULT 'open',assignee TEXT,status_changed_at INTEGER,resolved_at INTEGER,reopened_at INTEGER,reopen_count INTEGER,lifecycle_version INTEGER,first_inbound_at INTEGER,first_response_at INTEGER,first_response_kind TEXT,first_human_response_at INTEGER)");
    db.run('CREATE TABLE conversation_lifecycle_events(id TEXT,chat_id TEXT,kind TEXT,from_status TEXT,to_status TEXT,assignee TEXT,actor TEXT,created_at INTEGER)');
    db.run('CREATE TABLE messages(id TEXT,chat_id TEXT,sender TEXT,sender_name TEXT,text TEXT,timestamp INTEGER,is_from_me INTEGER,type TEXT,reply_to_id TEXT,quoted_json TEXT,reactions_json TEXT,transcription TEXT,status TEXT)');
    db.run('CREATE TABLE contact_dossiers(chat_id TEXT,name TEXT,phone TEXT,stage TEXT,facts_json TEXT,commitments_json TEXT,preferred_tone TEXT,notes TEXT,updated_at INTEGER)');
    db.run('CREATE TABLE drafts(id TEXT,chat_id TEXT,incoming_message_id TEXT,incoming_text TEXT,proposed_reply TEXT,reasoning TEXT,confidence REAL,status TEXT,created_at INTEGER)');
    db.run('CREATE TABLE contact_memories(id TEXT,brand_id TEXT,jid TEXT,content TEXT,created_at INTEGER)');
    db.run('CREATE TABLE webhook_archive(id TEXT,dedupe_key TEXT,provider TEXT,received_at INTEGER,signature_valid INTEGER,status TEXT,attempts INTEGER,replay_count INTEGER,dropped_count INTEGER,last_error TEXT,reason_code TEXT,raw_body TEXT,truncated INTEGER,headers_json TEXT,historical INTEGER,next_attempt_at INTEGER,processed_at INTEGER,updated_at INTEGER)');
    db.run('CREATE TABLE webhook_archive_contacts(archive_id TEXT,chat_id TEXT)');
    db.run('CREATE TABLE transport_health(id INTEGER,state TEXT,state_changed_at INTEGER,last_inbound_at INTEGER,last_receipt_at INTEGER,alert_active_since INTEGER,alert_episode_started_at INTEGER)');
    db.run('CREATE TABLE transport_recycle_attempts(id TEXT,attempted_at INTEGER,reason TEXT)');
    db.run(`CREATE TABLE idempotency_receipts(
      scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      state TEXT NOT NULL, status_code INTEGER, response_json TEXT, chat_id TEXT,
      reserved_at INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (scope, idempotency_key))`);
    db.query('INSERT INTO idempotency_receipts VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('v1:key-1:POST /api/v1/messages', 'order-1', 'abc123', 'completed', 201, '{"data":{"ok":true}}', '201@s.whatsapp.net', 1760000000000, 1760000000000, 1760086400000);
    db.query('INSERT INTO idempotency_receipts VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('dashboard:owner:POST /api/crm/tags', 'tag-1', 'def456', 'reserved', null, null, null, 1760000001000, 1760000001000, 1760086401000);
    db.close();
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: root, legacyBrand: 'store-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    expect(result.manifest.tables.find(t => t.table === 'idempotency_receipts')?.count).toBe(2);
    const receipts = pg.tables.get('idempotency_receipts') ?? [];
    expect(receipts).toHaveLength(2);
    expect(receipts.find(r => r.idempotency_key === 'order-1'))
      .toMatchObject({ state: 'completed', status_code: 201, chat_id: '201@s.whatsapp.net' });
    expect(receipts.find(r => r.idempotency_key === 'tag-1'))
      .toMatchObject({ state: 'reserved', status_code: null, response_json: null });
  });
});

test('refuses a populated target, without modifying any existing row', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'agent-quality.sqlite'));
    db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
    db.close();
    const pg = new FakePg();
    pg.tables.set('chats',[{brand_id:'other-store',id:'existing'}]);
    await expectRejection(importSqliteToPostgres({dataDir:root,legacyBrand:'store-1',apply:true,client:pg}), /not empty/i);
    expect(pg.tables.get('chats')).toEqual([{brand_id:'other-store',id:'existing'}]);
    expect(pg.importFingerprints).toHaveLength(0);
  });
});

test('refuses to import when the target row count is missing', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'agent-quality.sqlite'));
    db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
    db.close();
    const pg = new FakePg();
    pg.omitCountRow = true;
    await expectRejection(importSqliteToPostgres({
      dataDir: root, legacyBrand: 'store-1', apply: true, client: pg
    }), /Invalid PostgreSQL count/);
    expect(pg.importFingerprints).toHaveLength(0);
  });
});

test('hash mismatch rolls back import rows and import receipt', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'agent-quality.sqlite'));
    db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
    db.query('INSERT INTO agent_evaluations VALUES (?,?,?,?,?,?,?,?)').run('store-1','sc-1','returns',0,0,'policy','qhash',1760000000000);
    db.close();
    const pg = new FakePg();
    pg.corruptImport=true;
    await expectRejection(importSqliteToPostgres({dataDir:root,legacyBrand:'store-1',apply:true,client:pg}), /verification mismatch/i);
    expect(pg.tables.get('agent_evaluations')).toBeUndefined();
    expect(pg.importFingerprints).toHaveLength(0);
  });
});

test('verifies more than one page with keyset pagination', async () => {
  await asyncFixture(async root => {
    const db = new Database(join(root, 'agent-quality.sqlite'));
    db.run('CREATE TABLE agent_evaluations(brand_id TEXT,scenario_id TEXT,intent TEXT,resolved INTEGER,supported INTEGER,missing_source TEXT,question_hash TEXT,created_at INTEGER)');
    const insert=db.query('INSERT INTO agent_evaluations VALUES (?,?,?,?,?,?,?,?)');
    for(let i=0;i<263;i++) {
      insert.run('brand-a', 'case-'+String(i).padStart(4,'0'), 'shipping', i%2, 1, null, 'q'+i, 1760000000000+i);
    }
    db.close();
    const pg=new FakePg();
    const result=await importSqliteToPostgres({dataDir:root,legacyBrand:'brand-a',apply:true,client:pg});
    expect(result.manifest.tables.find(t=>t.table==='agent_evaluations')?.count).toBe(263);
    expect(pg.tables.get('agent_evaluations')?.length).toBe(263);
    expect(pg.executed.some(sql=>sql.includes('WHERE (') && sql.includes('COLLATE "C"'))).toBe(true);
    expect(pg.executed.some(sql=>/OFFSET/i.test(sql))).toBe(false);
  });
});

test('detects the older standalone knowledge and customer database filenames', () => {
  fixture(root => {
    const knowledge=new Database(join(root,'brand-knowledge.sqlite'));
    knowledge.run('CREATE TABLE brand_sources(source_id TEXT PRIMARY KEY,brand_id TEXT,type TEXT,locator TEXT,authority TEXT,locale TEXT,retired INTEGER)');
    knowledge.run('CREATE TABLE brand_source_versions(version_id TEXT PRIMARY KEY,source_id TEXT,hash TEXT,current INTEGER,last_checked INTEGER)');
    knowledge.run('CREATE TABLE knowledge_chunks(id INTEGER PRIMARY KEY,source_id TEXT,version_id TEXT,content TEXT,location TEXT,embedding_json TEXT)');
    knowledge.close();
    const customer=new Database(join(root,'agent-customer-context.sqlite'));
    customer.run('CREATE TABLE customer_facts(brand_id TEXT,contact_id TEXT,key TEXT,value TEXT,source_message_id TEXT,confidence REAL,verified_at INTEGER,expires_at INTEGER)');
    customer.run('CREATE TABLE customer_cases(case_id TEXT PRIMARY KEY,brand_id TEXT,contact_id TEXT,intent TEXT,source_message_id TEXT,status TEXT,provider_receipt_id TEXT,updated_at INTEGER)');
    customer.close();
    const manifest=inspectSqliteSources({dataDir:root,legacyBrand:'shop-x'});
    expect(manifest.sources.find(s=>s.file==='agent-knowledge.sqlite')?.actualFile).toBe('brand-knowledge.sqlite');
    expect(manifest.sources.find(s=>s.file==='agent-customer.sqlite')?.actualFile).toBe('agent-customer-context.sqlite');
  });
});

test('refuses ambiguous canonical and standalone SQLite files with possible split data', () => {
  fixture(root => {
    new Database(join(root,'agent-knowledge.sqlite')).close();
    new Database(join(root,'brand-knowledge.sqlite')).close();
    expect(()=>inspectSqliteSources({dataDir:root,legacyBrand:'shop-x'})).toThrow(/ambiguous|both/i);
  });
});

// Same historical-fixture trimming as the call-log import test: the importer
// accounts only for its contracted tables.
function trimToContractedTables(path: string): void {
  const historical = new Database(path);
  historical.run('DROP TRIGGER IF EXISTS memory_entity_history_delete');
  historical.run('DROP TRIGGER IF EXISTS memory_relationship_history_delete');
  for (const name of [
    'send_receipt_buffer', 'send_intent_events', 'send_attempts', 'send_intents',
    'inbound_jobs', 'inbound_job_events', 'inbound_job_clock',
    'learning_states', 'learning_reflections',
    'conversation_fold_messages', 'conversation_fold_sources', 'conversation_folds',
    'broadcast_campaigns', 'broadcast_opt_outs', 'broadcast_recipients',
    'meta_templates', 'meta_template_sync_state',
    'memory_graph_versions', 'memory_exclusive_relations',
    'memory_relationships', 'memory_entities', 'enterprise_memories',
    'kg_edges', 'kg_entities', 'entity_aspects',
    'predictive_scores', 'chat_pre_resolved_context',
    'crm_webhook_deliveries', 'crm_webhook_endpoints', 'crm_webhook_alerts', 'crm_api_keys',
    'crm_automations', 'crm_contact_tags', 'crm_contact_merges', 'crm_quick_replies', 'crm_tags',
    'enterprise_memory_events', 'experience_cases', 'experience_trajectories',
    'memory_embeddings',
    'fast_decision_observations', 'fast_decision_task_states', 'decision_envelopes',
    'ai_usage_records', 'budget_policies', 'budget_incidents'
  ]) {
    historical.run(`DROP TABLE IF EXISTS ${name}`);
  }
  historical.close();
}

test('offline import carries WhatsApp Flows definitions, sync state, and submissions (#900)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    const flows = store.getMetaFlowStore();
    flows.applySync([{
      flowId: 'flow-pg-1', name: 'Lead form', status: 'published', providerStatus: 'PUBLISHED',
      categories: ['LEAD_GENERATION'], validationErrors: [], structureValid: true, structureErrors: [],
      lastSyncedAt: 1760000000000,
    }], 1760000000000, true);
    flows.recordSubmission({
      id: 'sub-pg-1', chatId: '123@s.whatsapp.net', nativeMessageId: 'wamid-pg-1', flowId: 'flow-pg-1',
      fieldKeys: ['name'], fieldCount: 1, droppedFields: 0, status: 'landed', receivedAt: 1760000001000,
    });
    store.close();
    trimToContractedTables(join(data, 'fable_whatsapp.db'));
    const pg = new FakePg();
    const result = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: true, client: pg });
    expect(result.applied).toBe(true);
    const defs = pg.tables.get('meta_flows') ?? [];
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ brand_id: 'shop-1', flow_id: 'flow-pg-1', name: 'Lead form', structure_valid: 1 });
    expect(pg.tables.get('meta_flow_sync_state')?.[0]).toMatchObject({ brand_id: 'shop-1', flow_count: 1, last_sync_complete: 1 });
    expect(pg.tables.get('meta_flow_submissions')?.[0]).toMatchObject({
      brand_id: 'shop-1', native_message_id: 'wamid-pg-1', status: 'landed', received_at: 1760000001000,
    });
  });
});

test('a pre-Flows source without the Flows tables imports, but a recorded Flows version without them fails (#900)', async () => {
  await asyncFixture(async root => {
    const data = join(root, 'data');
    mkdirSync(data);
    const store = new SqliteStore({ dbPath: join(data, 'fable_whatsapp.db') });
    store.close();
    trimToContractedTables(join(data, 'fable_whatsapp.db'));
    const db = new Database(join(data, 'fable_whatsapp.db'));
    for (const name of ['meta_flow_submissions', 'meta_flow_sync_state', 'meta_flows']) db.run(`DROP TABLE ${name}`);
    db.close();
    const damaged = await importSqliteToPostgres({ dataDir: data, legacyBrand: 'shop-1', apply: false, client: new FakePg() })
      .then(() => undefined, (cause: unknown) => cause);
    expect(damaged).toBeInstanceOf(Error);
    expect(String(damaged)).toContain('meta_flows');
    const ledger = new Database(join(data, 'fable_whatsapp.db'));
    ledger.run("DELETE FROM schema_migrations WHERE store = 'memory.meta-flows'");
    ledger.close();
    const report = inspectSqliteSources({ dataDir: data, legacyBrand: 'shop-1' });
    expect(report.tables.find(t => t.table === 'meta_flows')?.count ?? 0).toBe(0);
  });
});
