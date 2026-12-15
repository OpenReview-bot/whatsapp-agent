import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { testDataDir } from './helpers/test-data-dir';
import { SendLedger, SendIntentConflictError, type SendIntentInput } from '../src/domain/send-ledger';

describe('SendLedger logical ID formatting and deduplication (FL-067)', () => {
  it('rejects blank, whitespace-only, or empty sourceId', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const invalidInputs: SendIntentInput[] = [
        {
          sourceKind: 'autopilot',
          sourceId: '',
          sourceRevision: 1,
          actionKind: 'text',
          chatId: '201000000001@s.whatsapp.net',
          text: 'Hello Sara',
          policyRevision: 1,
        },
        {
          sourceKind: 'autopilot',
          sourceId: '   ',
          sourceRevision: 1,
          actionKind: 'text',
          chatId: '201000000001@s.whatsapp.net',
          text: 'Hello Sara',
          policyRevision: 1,
        },
      ];

      for (const input of invalidInputs) {
        expect(() => ledger.createIntentWithStatus(input)).toThrow('Invalid send intent identity');
      }
    } finally {
      db.close();
    }
  });

  it('deduplicates identical logical IDs and returns existing intent without re-inserting', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const logicalId = 'exec:nudge:201000000001@s.whatsapp.net:task_campaign_b:1';
      const input: SendIntentInput = {
        sourceKind: 'autopilot',
        sourceId: logicalId,
        sourceRevision: 1,
        actionKind: 'text',
        chatId: '201000000001@s.whatsapp.net',
        text: 'Nudge #1: How is the campaign copy going?',
        policyRevision: 1,
      };

      const first = ledger.createIntentWithStatus(input);
      expect(first.created).toBe(true);
      expect(first.intent.id).toBeDefined();
      expect(first.intent.sourceId).toBe(logicalId);
      expect(first.intent.state).toBe('queued');

      const second = ledger.createIntentWithStatus(input);
      expect(second.created).toBe(false);
      expect(second.intent.id).toBe(first.intent.id);
      expect(second.intent.sourceId).toBe(logicalId);

      // Verify DB row count is strictly 1
      const count = db.prepare('SELECT COUNT(*) as cnt FROM send_intents WHERE source_id = ?').get(logicalId);
      expect(count).toEqual({ cnt: 1 });
    } finally {
      db.close();
    }
  });

  it('throws SendIntentConflictError when same logical ID is reused with conflicting text payload', () => {
    const db = new Database(':memory:');
    try {
      const ledger = new SendLedger(db);
      const logicalId = 'exec:check_in:201000000001@s.whatsapp.net:task_campaign_b:1735689600000';
      const input: SendIntentInput = {
        sourceKind: 'autopilot',
        sourceId: logicalId,
        sourceRevision: 1,
        actionKind: 'text',
        chatId: '201000000001@s.whatsapp.net',
        text: 'Check-in: original wording',
        policyRevision: 1,
      };

      const first = ledger.createIntentWithStatus(input);
      expect(first.created).toBe(true);

      const conflictingInput: SendIntentInput = {
        ...input,
        text: 'Check-in: completely modified wording',
      };

      expect(() => ledger.createIntentWithStatus(conflictingInput)).toThrow(SendIntentConflictError);
    } finally {
      db.close();
    }
  });

  it('maintains deduplication and intent state across persistent SQLite process restarts', () => {
    const dir = testDataDir('send-ledger-logical-id');
    const dbPath = join(dir, 'test-ledger.sqlite');

    const logicalId = 'exec:digest:2026-12-11-18:00:201000000009@s.whatsapp.net';
    let intentId = '';

    // Phase 1: create and accept intent in first database session
    {
      const db1 = new Database(dbPath);
      try {
        const ledger1 = new SendLedger(db1);
        const input: SendIntentInput = {
          sourceKind: 'autopilot',
          sourceId: logicalId,
          sourceRevision: 1,
          actionKind: 'text',
          chatId: '201000000009@s.whatsapp.net',
          text: 'Daily Executive Digest: 3 tasks active',
          policyRevision: 1,
        };
        const res = ledger1.createIntentWithStatus(input);
        expect(res.created).toBe(true);
        intentId = res.intent.id;

        // Transition through attempting to accepted
        const claimResult = ledger1.claim(intentId, 'lease_worker_1', Date.now());
        expect(claimResult).toBeDefined();
        if (!claimResult) throw new Error('expected claimResult');
        const acceptedIntent = ledger1.accepted(intentId, claimResult.attempt.id, 'msg_native_999');
        expect(acceptedIntent?.state).toBe('accepted');
      } finally {
        db1.close();
      }
    }

    // Phase 2: reopen database in a simulated new process session
    {
      const db2 = new Database(dbPath);
      try {
        const ledger2 = new SendLedger(db2);
        const input: SendIntentInput = {
          sourceKind: 'autopilot',
          sourceId: logicalId,
          sourceRevision: 1,
          actionKind: 'text',
          chatId: '201000000009@s.whatsapp.net',
          text: 'Daily Executive Digest: 3 tasks active',
          policyRevision: 1,
        };

        const res2 = ledger2.createIntentWithStatus(input);
        expect(res2.created).toBe(false);
        expect(res2.intent.id).toBe(intentId);
        expect(res2.intent.state).toBe('accepted');
        expect(res2.intent.nativeMessageId).toBe('msg_native_999');
      } finally {
        db2.close();
      }
    }
  });
});
