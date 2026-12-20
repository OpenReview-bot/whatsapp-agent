import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { SalesCatalogStore } from '../src/sales/catalog-store';
import { SalesOrdersStore } from '../src/sales/orders-store';
import { ProposalStore } from '../src/sales/proposal-store';
import { ConnectorSettings } from '../src/agent/connector-settings';
import { ConversationInitiator } from '../src/agent/conversation-initiator';
import { QualityLoop } from '../src/agent/quality-loop';
import { TaskSwitchEngine } from '../src/agent/task-switch-engine';
import { ActionJournal } from '../src/agent/tools';
import { BrandKnowledgeStore } from '../src/agent/brand-knowledge';
import { InboundPlanner } from '../src/agent/inbound-planner';
import { CustomerContextStore } from '../src/agent/customer-context';
import { TeamConsensusEngine } from '../src/agent/team-coordinator/executive/team-consensus-engine';
import { RsiLedger } from '../src/domain/rsi-ledger';
import { PredictiveScoreStore } from '../src/sales/predictive-scorer';
import { CrmStore } from '../src/crm/crm-store';
import { InboundJobLedger } from '../src/domain/inbound-job-ledger';
import { FoldRepository } from '../src/domain/fold-repository';
import { BroadcastStore } from '../src/domain/broadcast-store';
import { EntityGraphStore } from '../src/domain/entity-graph';
import { ExperienceEvolutionLedger } from '../src/domain/experience-ledger';
import { AspectMemoryStore } from '../src/domain/aspect-memory';

// #248 part 2: every runtime SQLite store records its schema version, so an upgrade knows where it
// starts and a newer data directory is refused.
type Closable = { close(): void };

const OWNED: Array<[string, (dbPath: string) => Closable]> = [
  ['identity.contacts', (dbPath) => new ContactIdentityDirectory({ dbPath })],
  ['sales.catalog', (dbPath) => new SalesCatalogStore({ dbPath })],
  ['sales.orders', (dbPath) => new SalesOrdersStore({ dbPath })],
  ['sales.proposals', (dbPath) => new ProposalStore({ dbPath })],
  ['agent.connectors', (dbPath) => new ConnectorSettings({ dbPath })],
  ['agent.initiations', (dbPath) => new ConversationInitiator({ dbPath, sendDirectMessage: async () => 'sent' })],
  ['agent.quality', (dbPath) => new QualityLoop({ dbPath })],
  ['agent.task_claims', (dbPath) => new TaskSwitchEngine({ dbPath })],
  ['agent.actions', (dbPath) => new ActionJournal({ dbPath })],
  ['agent.brand_knowledge', (dbPath) => new BrandKnowledgeStore({ dbPath })],
  ['agent.inbound_planner', (dbPath) => new InboundPlanner({
    planner: { run: async () => { throw new Error('not used'); } },
    registry: { list: () => [] },
    policy: { brandId: 'default', allowedScopes: [], allowWrites: false, maxSteps: 1 },
    dbPath,
  })],
  ['agent.customer_context', (dbPath) => new CustomerContextStore({ dbPath })],
  ['executive.consensus', (dbPath) => new TeamConsensusEngine({ dbPath })],
  ['rsi', (dbPath) => new RsiLedger({ dbPath })],
];

const SHARED: Array<[string, (db: Database) => unknown]> = [
  ['sales.predictive', (db) => new PredictiveScoreStore(db)],
  ['crm', (db) => new CrmStore(db)],
  ['memory.inbound_jobs', (db) => new InboundJobLedger(db)],
  ['memory.folds', (db) => new FoldRepository(db)],
  ['memory.broadcasts', (db) => new BroadcastStore(db)],
  ['memory.entity_graph', (db) => new EntityGraphStore(db)],
  ['memory.experience', (db) => new ExperienceEvolutionLedger(db)],
  ['memory.aspects', (db) => new AspectMemoryStore(db)],
];

/** Stores that have moved past their baseline; every other store is at version 1. */
const CURRENT_VERSION: Readonly<Record<string, number>> = { 'sales.predictive': 2, crm: 3, 'sales.catalog': 3, 'memory.inbound_jobs': 2, 'identity.contacts': 3, 'sales.orders': 2, 'executive.consensus': 2 };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'store-versions-'));
  dirs.push(dir);
  return join(dir, 'store.sqlite');
}

function versionsIn(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return readSchemaVersions(db);
  } finally {
    db.close();
  }
}

describe('every runtime store records its schema version (#248)', () => {
  it.each(OWNED)('%s records its baseline in its own file, once', (store, open) => {
    const path = tempFile();
    open(path).close();
    open(path).close();
    expect(versionsIn(path)).toEqual([{ store, version: CURRENT_VERSION[store] ?? 1 }]);
  });

  it.each(OWNED)('%s refuses a file written by a newer release', (store, open) => {
    const path = tempFile();
    open(path).close();
    const db = new Database(path);
    db.run('INSERT INTO schema_migrations (store, version, name, applied_at) VALUES (?, ?, ?, 0)', [store, (CURRENT_VERSION[store] ?? 1) + 1, 'future']);
    db.close();
    expect(() => open(path)).toThrow(/Update the app/);
  });

  it.each(SHARED)('%s records its baseline in the database it shares', (store, open) => {
    const db = new Database(':memory:');
    try {
      open(db);
      open(db);
      expect(readSchemaVersions(db)).toEqual([{ store, version: CURRENT_VERSION[store] ?? 1 }]);
    } finally {
      db.close();
    }
  });
});

describe('repairs that run on every open (#248)', () => {
  it('re-indexes knowledge chunks that have no search row, after the baseline', () => {
    const path = tempFile();
    new BrandKnowledgeStore({ dbPath: path }).close();
    const db = new Database(path);
    db.run("INSERT INTO knowledge_chunks (source_id, version_id, content, location) VALUES ('s', 'v', 'Refund Policy', 'section:1')");
    db.close();
    new BrandKnowledgeStore({ dbPath: path }).close();
    const check = new Database(path, { readonly: true });
    expect(check.query("SELECT COUNT(*) AS n FROM knowledge_fts WHERE knowledge_fts MATCH 'refund'").get()).toEqual({ n: 1 });
    check.close();
  });

  it('drops the old one-parent merge index if an older release put it back', () => {
    const path = tempFile();
    new ContactIdentityDirectory({ dbPath: path }).close();
    const db = new Database(path);
    db.run('CREATE UNIQUE INDEX idx_identity_merges_active_child ON identity_merges(brand_id, related_contact_id)');
    db.close();
    new ContactIdentityDirectory({ dbPath: path }).close();
    const check = new Database(path, { readonly: true });
    expect(check.query("SELECT name FROM sqlite_master WHERE name = 'idx_identity_merges_active_child'").get()).toBeNull();
    check.close();
  });
});
