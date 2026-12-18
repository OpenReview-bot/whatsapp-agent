import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { testDataDir } from './helpers/test-data-dir';
import { InboundJobLedger } from '../src/domain/inbound-job-ledger';
import { SendLedger, type SendIntentInput } from '../src/domain/send-ledger';
import { CrmStore } from '../src/crm/crm-store';
import { DiagnosticsCore } from '../src/observability/diagnostics-core';
import type { ChatMessage } from '../src/domain/types';
import { resolveRetentionPolicy } from '../src/persistence/retention-policy';
import { runRetentionSweep } from '../src/persistence/retention-sweep';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const CHAT = '201000000001@s.whatsapp.net';

function mediaMessage(id: string, bytes = 64): ChatMessage {
  return {
    id,
    chatId: CHAT,
    sender: CHAT,
    senderName: 'Customer',
    text: `caption of ${id}`,
    timestamp: NOW - 100 * DAY,
    isFromMe: false,
    type: 'image',
    mediaBuffer: Buffer.alloc(bytes, 7),
    quotedMessage: { id: 'q1', sender: CHAT, text: 'quoted text', type: 'text' },
  };
}

function completedJob(ledger: InboundJobLedger, id: string, completedAt: number, bytes = 64): string {
  const { job } = ledger.createJob(mediaMessage(id, bytes), completedAt - DAY);
  ledger.claim(job.id, 'worker', completedAt - 1_000);
  ledger.complete(job.id, completedAt);
  return job.id;
}

function failedJob(ledger: InboundJobLedger, id: string, failedAt: number): string {
  const { job } = ledger.createJob(mediaMessage(id), failedAt - DAY);
  ledger.claim(job.id, 'worker', failedAt - 1_000);
  ledger.failAttempt(job.id, 'boom', failedAt, { maxAttempts: 1, retryDelayMs: 0 });
  return job.id;
}

function textIntent(sourceId: string, text = 'hello customer'): SendIntentInput {
  return {
    sourceKind: 'autopilot',
    sourceId,
    sourceRevision: 1,
    actionKind: 'text',
    chatId: CHAT,
    text,
    policyRevision: 1,
  };
}

function ageIntent(db: Database, id: string, state: string, updatedAt: number): void {
  db.prepare('UPDATE send_intents SET state = ?, updated_at = ? WHERE id = ?').run(state, updatedAt, id);
}

function tableResult(report: ReturnType<typeof runRetentionSweep>, table: string) {
  const found = report.tables.find((t) => t.table === table);
  if (!found) throw new Error(`missing result for ${table}`);
  return found;
}

describe('retention sweep: inbound jobs (#452)', () => {
  it('empties media bytes of completed jobs after 7d, preserving the row and its payload', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const old = completedJob(ledger, 'm-old', NOW - 10 * DAY);
      const young = completedJob(ledger, 'm-young', NOW - 2 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(report.ok).toBe(true);
      expect(tableResult(report, 'inbound_jobs').emptied).toBe(1);
      expect(tableResult(report, 'inbound_jobs').deleted).toBe(0);

      const emptied = ledger.getJob(old);
      expect(emptied?.state).toBe('completed');
      expect(emptied?.payload.mediaBuffer).toBeUndefined();
      expect(emptied?.payload.text).toBe('caption of m-old');
      expect(emptied?.payload.quotedMessage?.text).toBe('quoted text');
      expect(ledger.getJob(young)?.payload.mediaBuffer).toBeDefined();
      // The forensic event trail survives the empty step.
      expect(ledger.getEvents(old).length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('keeps failed-job media for 30d of debugging, then empties it', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const recentFailure = failedJob(ledger, 'm-fail-young', NOW - 10 * DAY);
      const oldFailure = failedJob(ledger, 'm-fail-old', NOW - 40 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'inbound_jobs').emptied).toBe(1);
      expect(ledger.getJob(recentFailure)?.payload.mediaBuffer).toBeDefined();
      expect(ledger.getJob(oldFailure)?.payload.mediaBuffer).toBeUndefined();
      expect(ledger.getJob(oldFailure)?.lastError).toBe('boom');
    } finally {
      db.close();
    }
  });

  it('deletes terminal jobs after 90d and never touches pending or claimed work', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const oldCompleted = completedJob(ledger, 'm-del', NOW - 100 * DAY);
      const keptCompleted = completedJob(ledger, 'm-keep', NOW - 40 * DAY);
      const { job: pending } = ledger.createJob(mediaMessage('m-pending'), NOW - 200 * DAY);
      const { job: claimed } = ledger.createJob(mediaMessage('m-claimed'), NOW - 200 * DAY);
      ledger.claim(claimed.id, 'worker', NOW - 200 * DAY + 1_000, 365 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'inbound_jobs').deleted).toBe(1);
      expect(ledger.getJob(oldCompleted)).toBeUndefined();
      expect(ledger.getJob(keptCompleted)).toBeDefined();
      expect(ledger.getJob(pending.id)?.payload.mediaBuffer).toBeDefined();
      expect(ledger.getJob(claimed.id)?.payload.mediaBuffer).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('deletes job events only once the parent job is terminal or gone', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const live = ledger.createJob(mediaMessage('m-live'), NOW - 200 * DAY).job;
      const done = completedJob(ledger, 'm-done', NOW - 200 * DAY);
      db.prepare('INSERT INTO inbound_job_events (id, job_id, from_state, to_state, reason, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
        .run('orphan-event', 'gone-job', 'completed', 'work_done', NOW - 200 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'inbound_job_events').deleted).toBeGreaterThan(0);
      // The live job keeps its full history however old it is.
      expect(ledger.getEvents(live.id).length).toBeGreaterThan(0);
      expect(ledger.getEvents(done)).toEqual([]);
      const orphan = db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM inbound_job_events WHERE id = ?').get('orphan-event');
      expect(orphan?.c).toBe(0);
    } finally {
      db.close();
    }
  });

  it('reclaims completed-job media bytes: table size drops and the freelist grows', () => {
    const dir = testDataDir('retention-freelist');
    const db = new Database(join(dir, 'test.db'));
    try {
      db.run('PRAGMA journal_mode = WAL');
      const ledger = new InboundJobLedger(db);
      for (let i = 0; i < 80; i++) completedJob(ledger, `m-big-${i}`, NOW - 100 * DAY, 32_768);
      db.run('PRAGMA wal_checkpoint(TRUNCATE)');
      const sizeBefore = (db.query<{ s: number }, []>("SELECT SUM(pgsize) AS s FROM dbstat WHERE name = 'inbound_jobs'").get()?.s ?? 0);
      const freelistBefore = (db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(report.ok).toBe(true);
      expect(tableResult(report, 'inbound_jobs').deleted).toBe(80);

      const sizeAfter = (db.query<{ s: number }, []>("SELECT COALESCE(SUM(pgsize), 0) AS s FROM dbstat WHERE name = 'inbound_jobs'").get()?.s ?? 0);
      const freelistAfter = (db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0);
      expect(sizeAfter).toBeLessThan(sizeBefore / 4);
      expect(freelistAfter).toBeGreaterThan(freelistBefore);
      expect(report.freelistBytesAfter).toBeGreaterThan(report.freelistBytesBefore);
    } finally {
      db.close();
    }
  });
});

describe('retention sweep: send ledger (#452)', () => {
  it('empties terminal intent payloads while keeping the ledger row decodable and dedupe intact', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const { intent } = ledger.createIntentWithStatus(textIntent('src-1', 'price is 100'), NOW - 40 * DAY);
      ageIntent(db, intent.id, 'delivered', NOW - 40 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_intents').emptied).toBe(1);

      const after = ledger.getIntent(intent.id);
      expect(after?.state).toBe('delivered');
      expect(after?.text).toBe('');
      expect(after?.payloadRedactedAt).toBe(NOW);
      // Replay dedupe still resolves to the same ledger row via its payload hash.
      expect(ledger.getBySource(textIntent('src-1', 'price is 100'))?.id).toBe(intent.id);
    } finally {
      db.close();
    }
  });

  it('empties sticker bytes and reaction text without breaking their decoders', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      // A minimal valid WebP sticker payload, built dynamically.
      const stickerBytes = Buffer.alloc(20);
      stickerBytes.write('RIFF', 0, 'ascii');
      stickerBytes.writeUInt32LE(12, 4);
      stickerBytes.write('WEBP', 8, 'ascii');
      stickerBytes.write('VP8 ', 12, 'ascii');
      const sticker = stickerBytes.toString('base64');
      const stickerIntent = ledger.createIntentWithStatus({
        sourceKind: 'ui', sourceId: 'sticker-1', sourceRevision: 1, actionKind: 'sticker',
        chatId: CHAT, text: '[Sticker]', stickerBase64: sticker, policyRevision: 1,
      }, NOW - 40 * DAY).intent;
      ageIntent(db, stickerIntent.id, 'accepted', NOW - 40 * DAY);
      const reaction = ledger.createIntentWithStatus({
        sourceKind: 'ui', sourceId: 'reaction-1', sourceRevision: 1, actionKind: 'reaction',
        chatId: CHAT, text: '👍', replyToMessageId: 'm-1', policyRevision: 1,
      }, NOW - 40 * DAY).intent;
      ageIntent(db, reaction.id, 'read', NOW - 40 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_intents').emptied).toBe(2);
      expect(ledger.getIntent(stickerIntent.id)?.stickerBase64).toBeUndefined();
      expect(ledger.getIntent(reaction.id)?.text).toBe('');
    } finally {
      db.close();
    }
  });

  it('never empties team intents: their payload is the approval-digest evidence', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const { intent } = ledger.createIntentWithStatus(textIntent('src-team'), NOW - 100 * DAY);
      // Forge a team-source row directly: the team provenance path is exercised elsewhere.
      db.prepare("UPDATE send_intents SET source_kind = 'team', state = 'delivered', updated_at = ? WHERE id = ?")
        .run(NOW - 100 * DAY, intent.id);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_intents').emptied).toBe(0);
      const row = db.query<{ payload_json: string }, [string]>('SELECT payload_json FROM send_intents WHERE id = ?').get(intent.id);
      expect(row?.payload_json).toContain('hello customer');
    } finally {
      db.close();
    }
  });

  it('erasure wins: an erased intent payload is never resurrected or rewritten', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const { intent } = ledger.createIntentWithStatus(textIntent('src-erased'), NOW - 100 * DAY);
      db.prepare("UPDATE send_intents SET state = 'failed', updated_at = ?, chat_id = 'erased:x', payload_json = ? WHERE id = ?")
        .run(NOW - 100 * DAY, '{"erased":true}', intent.id);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_intents').emptied).toBe(0);
      const row = db.query<{ payload_json: string }, [string]>('SELECT payload_json FROM send_intents WHERE id = ?').get(intent.id);
      expect(row?.payload_json).toBe('{"erased":true}');
      expect(() => ledger.getIntent(intent.id)).toThrow();
    } finally {
      db.close();
    }
  });

  it('deletes attempts and events by age only behind terminal intents', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const done = ledger.createIntentWithStatus(textIntent('src-done'), NOW - 200 * DAY).intent;
      const live = ledger.createIntentWithStatus(textIntent('src-live'), NOW - 200 * DAY).intent;
      ageIntent(db, done.id, 'delivered', NOW - 200 * DAY);
      for (const intentId of [done.id, live.id]) {
        db.prepare('INSERT INTO send_attempts (id, intent_id, lease_owner, started_at, finished_at, outcome, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(`att-${intentId}`, intentId, 'w', NOW - 200 * DAY, NOW - 200 * DAY, 'accepted', 't');
        db.prepare('INSERT INTO send_intent_events (id, intent_id, from_state, to_state, reason, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
          .run(`ev-${intentId}`, intentId, 'accepted', 'done', NOW - 200 * DAY);
      }

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_attempts').deleted).toBe(1);
      // The done intent loses both its creation event and the seeded one.
      expect(tableResult(report, 'send_intent_events').deleted).toBe(2);
      expect(ledger.getAttempts(live.id)).toHaveLength(1);
      expect(ledger.getEvents(live.id)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('deletes terminal intents after a year, cascading any straggler child rows', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const old = ledger.createIntentWithStatus(textIntent('src-old'), NOW - 400 * DAY).intent;
      ageIntent(db, old.id, 'failed', NOW - 400 * DAY);
      // A straggler attempt younger than its own delete window must not orphan.
      db.prepare('INSERT INTO send_attempts (id, intent_id, lease_owner, started_at, finished_at, outcome, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('att-straggler', old.id, 'w', NOW - DAY, NOW - DAY, 'pre_send_failed', 't');
      const uncertain = ledger.createIntentWithStatus(textIntent('src-uncertain'), NOW - 400 * DAY).intent;
      ageIntent(db, uncertain.id, 'uncertain', NOW - 400 * DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'send_intents').deleted).toBe(1);
      expect(ledger.getIntent(old.id)).toBeUndefined();
      expect(ledger.getIntent(uncertain.id)).toBeDefined();
      const orphans = db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM send_attempts WHERE intent_id = ?').get(old.id);
      expect(orphans?.c).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('retention sweep: deliveries, archive, receipts (#452)', () => {
  it('truncates long delivery errors at 30d and deletes deliveries at 90d', () => {
    const db = new Database(':memory:');
    try {
      expect(new CrmStore(db)).toBeDefined();
      const insert = db.prepare('INSERT INTO crm_webhook_deliveries (id, brand_id, endpoint_id, event, status_code, ok, error, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('d-old', 'default', 'ep1', 'message.sent', 500, 0, 'x'.repeat(2_000), 12, NOW - 100 * DAY);
      insert.run('d-mid', 'default', 'ep1', 'message.sent', 500, 0, 'y'.repeat(2_000), 12, NOW - 40 * DAY);
      insert.run('d-young', 'default', 'ep1', 'message.sent', 200, 1, null, 12, NOW - DAY);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      const result = tableResult(report, 'crm_webhook_deliveries');
      expect(result.deleted).toBe(1);
      // The ancient row is emptied and deleted in the same first sweep: the
      // two steps are ordered, not separated by a run.
      expect(result.emptied).toBe(2);
      const mid = db.query<{ error: string; status_code: number }, [string]>('SELECT error, status_code FROM crm_webhook_deliveries WHERE id = ?').get('d-mid');
      expect(mid?.error.length).toBe(512);
      expect(mid?.status_code).toBe(500);
      expect(db.prepare('SELECT id FROM crm_webhook_deliveries WHERE id = ?').get('d-young')).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('never truncates or deletes pending and failed outbox deliveries (#453)', () => {
    const db = new Database(':memory:');
    try {
      db.run(`CREATE TABLE crm_webhook_deliveries (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT)`);
      const insert = db.prepare('INSERT INTO crm_webhook_deliveries VALUES (?, ?, ?, ?)');
      for (const state of ['pending', 'failed', 'delivered', 'dead']) insert.run(state, state, NOW - 100 * DAY, 'x'.repeat(2000));
      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      const result = tableResult(report, 'crm_webhook_deliveries');
      expect(result.deleted).toBe(2);
      expect(result.emptied).toBe(2);
      const live = db.query<{ id: string; bytes: number }, []>('SELECT id, length(error) AS bytes FROM crm_webhook_deliveries ORDER BY id').all();
      expect(live).toEqual([{ id: 'failed', bytes: 2000 }, { id: 'pending', bytes: 2000 }]);
    } finally {
      db.close();
    }
  });

  it('empties archive bodies two-step: processed at 30d, dead/error kept 90d, rows deleted at 180d', () => {
    const db = new Database(':memory:');
    try {
      db.run(`CREATE TABLE webhook_archive (
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
        received_at INTEGER NOT NULL, signature_valid INTEGER, status TEXT NOT NULL DEFAULT 'received',
        attempts INTEGER NOT NULL DEFAULT 0, replay_count INTEGER NOT NULL DEFAULT 0,
        dropped_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, reason_code TEXT,
        raw_body TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
        headers_json TEXT NOT NULL DEFAULT '{}', historical INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, processed_at INTEGER, updated_at INTEGER NOT NULL)`);
      const insert = db.prepare('INSERT INTO webhook_archive (id, dedupe_key, provider, received_at, status, raw_body, processed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('a-proc-mid', 'k1', 'meta-cloud', NOW - 40 * DAY, 'processed', '{"big":true}', NOW - 40 * DAY, NOW - 40 * DAY);
      insert.run('a-dead-mid', 'k2', 'meta-cloud', NOW - 40 * DAY, 'dead', '{"forensic":true}', null, NOW - 40 * DAY);
      insert.run('a-dead-old', 'k3', 'meta-cloud', NOW - 100 * DAY, 'dead', '{"forensic":true}', null, NOW - 100 * DAY);
      insert.run('a-ancient', 'k4', 'meta-cloud', NOW - 200 * DAY, 'processed', '{"big":true}', NOW - 200 * DAY, NOW - 200 * DAY);
      insert.run('a-live', 'k5', 'meta-cloud', NOW - 200 * DAY, 'accepted', '{"live":true}', null, NOW - 200 * DAY);
      db.run('CREATE TABLE webhook_archive_contacts (archive_id TEXT NOT NULL, chat_id TEXT NOT NULL, PRIMARY KEY (archive_id, chat_id))');
      db.run("INSERT INTO webhook_archive_contacts VALUES ('a-ancient', 'contact-1'), ('a-live', 'contact-2')");

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      const result = tableResult(report, 'webhook_archive');
      // a-proc-mid + a-dead-old + a-ancient (emptied, then deleted) = 3.
      expect(result.emptied).toBe(3);
      expect(result.deleted).toBe(1);
      const body = (id: string) => db.query<{ raw_body: string }, [string]>('SELECT raw_body FROM webhook_archive WHERE id = ?').get(id)?.raw_body;
      expect(body('a-proc-mid')).toBe('');
      expect(body('a-dead-mid')).toBe('{"forensic":true}');
      expect(body('a-dead-old')).toBe('');
      expect(body('a-ancient')).toBeUndefined();
      expect(body('a-live')).toBe('{"live":true}');
      expect(result.cascaded).toBe(1);
      expect(db.query<{ archive_id: string }, []>('SELECT archive_id FROM webhook_archive_contacts').all()).toEqual([{ archive_id: 'a-live' }]);
    } finally {
      db.close();
    }
  });

  it('deletes idempotency receipts once expired and aged past the policy window', () => {
    const db = new Database(':memory:');
    try {
      db.run(`CREATE TABLE idempotency_receipts (
        scope TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
        status_code INTEGER, response_json TEXT, state TEXT NOT NULL,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(scope, key))`);
      const insert = db.prepare('INSERT INTO idempotency_receipts (scope, key, request_hash, status_code, response_json, state, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('k1', 'old', 'h', 200, '{}', 'completed', NOW - 30 * 3_600_000, NOW - 30 * 3_600_000);
      insert.run('k1', 'fresh', 'h', 200, '{}', 'completed', NOW + 3_600_000, NOW - 3_600_000);
      insert.run('k1', 'reserved', 'h', null, null, 'reserved', NOW + 60_000, NOW - 1_000);

      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(tableResult(report, 'idempotency_receipts').deleted).toBe(1);
      const left = db.query<{ key: string }, []>('SELECT key FROM idempotency_receipts ORDER BY key').all();
      expect(left.map((r) => r.key)).toEqual(['fresh', 'reserved']);
    } finally {
      db.close();
    }
  });

  it('skips absent tables (archive and receipts land with sibling PRs) without failing', () => {
    const db = new Database(':memory:');
    try {
      expect(new InboundJobLedger(db)).toBeDefined();
      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW });
      expect(report.ok).toBe(true);
      expect(tableResult(report, 'webhook_archive').status).toBe('skipped');
      expect(tableResult(report, 'idempotency_receipts').status).toBe('skipped');
      expect(tableResult(report, 'send_intents').status).toBe('skipped');
    } finally {
      db.close();
    }
  });
});

describe('retention sweep: budgets, failure surfacing, dry-run (#452)', () => {
  it('honors the per-run row budget across batches and resumes next run', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      for (let i = 0; i < 1_200; i++) completedJob(ledger, `m-budget-${i}`, NOW - 10 * DAY);
      const policy = resolveRetentionPolicy({ WA_RETENTION_BATCH_SIZE: '500', WA_RETENTION_RUN_BUDGET: '700' });

      const first = runRetentionSweep(db, policy, { now: NOW });
      expect(first.ok).toBe(true);
      expect(first.budgetExhausted).toBe(true);
      expect(tableResult(first, 'inbound_jobs').emptied).toBe(700);
      expect(tableResult(first, 'inbound_jobs').batches).toBe(2);

      const second = runRetentionSweep(db, policy, { now: NOW });
      expect(tableResult(second, 'inbound_jobs').emptied).toBe(500);
      expect(second.budgetExhausted).toBe(false);
    } finally {
      db.close();
    }
  });

  it('surfaces a mid-sweep failure with partial progress and never reports success', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      expect(new CrmStore(db)).toBeDefined();
      for (let i = 0; i < 600; i++) completedJob(ledger, `m-poison-${i}`, NOW - 10 * DAY + i * 60_000);
      db.prepare('INSERT INTO crm_webhook_deliveries (id, brand_id, endpoint_id, event, status_code, ok, error, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('d-del', 'default', 'ep1', 'message.sent', 200, 1, null, 5, NOW - 100 * DAY);
      // Batch 1 (500 rows) commits; the poisoned row aborts batch 2.
      db.run(`CREATE TRIGGER retention_poison BEFORE UPDATE ON inbound_jobs
        WHEN NEW.id = '${CHAT}:m-poison-550'
        BEGIN SELECT RAISE(ABORT, 'injected retention failure'); END`);

      const diagnostics = new DiagnosticsCore({ now: () => NOW });
      const events: string[] = [];
      const report = runRetentionSweep(db, resolveRetentionPolicy({}), {
        now: NOW,
        diagnostics,
        onEvent: (event) => events.push(event),
      });

      expect(report.ok).toBe(false);
      const jobs = tableResult(report, 'inbound_jobs');
      expect(jobs.status).toBe('failed');
      expect(jobs.emptied).toBe(500);
      expect(jobs.error).toBeDefined();
      // Other tables still ran: the failure stops its own table only.
      expect(tableResult(report, 'crm_webhook_deliveries').deleted).toBe(1);
      expect(events).toContain('retention_sweep_failed');
      expect(events).not.toContain('retention_sweep_completed');
      const snapshot = diagnostics.snapshot();
      expect(snapshot.health).toBe('degraded');
      expect(snapshot.incidents.some((i) => i.worker === 'scheduler')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('dry-run counts candidates without mutating anything', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const id = completedJob(ledger, 'm-dry', NOW - 100 * DAY);
      const report = runRetentionSweep(db, resolveRetentionPolicy({}), { now: NOW, dryRun: true });
      expect(report.dryRun).toBe(true);
      expect(tableResult(report, 'inbound_jobs').deleted).toBe(1);
      expect(ledger.getJob(id)?.payload.mediaBuffer).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('a disabled policy sweeps nothing and says so', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new InboundJobLedger(db);
      const id = completedJob(ledger, 'm-off', NOW - 100 * DAY);
      const report = runRetentionSweep(db, resolveRetentionPolicy({ WA_RETENTION_ENABLED: 'off' }), { now: NOW });
      expect(report.ok).toBe(true);
      expect(report.disabled).toBe(true);
      expect(ledger.getJob(id)).toBeDefined();
    } finally {
      db.close();
    }
  });
});
