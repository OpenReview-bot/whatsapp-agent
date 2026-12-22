import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { RECEIPT_BUFFER_MAX_AGE_MS, type SendIntentInput, type SendLedger } from '../src/domain/send-ledger';

/**
 * #210 (AC-15): receipts that arrive early, late, twice or out of order converge on one state,
 * and an ambiguous send is never resent automatically. Fake transport and real SQLite files:
 * these prove ledger behavior, not live WhatsApp delivery.
 */
const CHAT = '201222222222@s.whatsapp.net';
const dirs: string[] = [];
const open: MemoryStore[] = [];

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wa-receipts-'));
  dirs.push(dir);
  return join(dir, 'messages.sqlite');
}
const store = (path: string) => {
  const s = new MemoryStore({ dataDir: ':memory:', dbPath: path });
  open.push(s);
  return s;
};
const input = (sourceId: string): SendIntentInput => ({
  sourceKind: 'ui', sourceId, sourceRevision: 1, actionKind: 'text',
  chatId: CHAT, text: 'Hello', policyRevision: 1
});

/** Claims and starts the network call, returning the attempt id; the transport answer is up to the test. */
function inFlight(ledger: SendLedger, sourceId: string, at = Date.now()) {
  const intent = ledger.createIntent(input(sourceId), at);
  const claimed = ledger.claim(intent.id, 'worker', at, 30_000);
  if (!claimed) throw new Error('Expected claim');
  expect(ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, at + 1)).toBe(true);
  return { id: intent.id, attemptId: claimed.attempt.id };
}

afterEach(() => {
  for (const s of open.splice(0)) { try { s.close(); } catch { /* already closed */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('receipt buffer (#210)', () => {
  it('keeps a receipt that beats the acceptance and applies it when the native id is recorded', () => {
    const ledger = store(dbPath()).getSendLedger();
    const { id, attemptId } = inFlight(ledger, 'early-1');
    expect(ledger.advanceReceipt(CHAT, 'wamid-early', 'delivered')).toBeUndefined();
    expect(ledger.bufferedReceiptCount()).toBe(1);
    expect(ledger.accepted(id, attemptId, 'wamid-early')?.state).toBe('delivered');
    expect(ledger.bufferedReceiptCount()).toBe(0);
    expect(ledger.getEvents(id).map((e) => e.reason)).toContain('whatsapp_receipt_buffered');
  });

  it('out-of-order and duplicate early receipts converge on the highest state', () => {
    const ledger = store(dbPath()).getSendLedger();
    const { id, attemptId } = inFlight(ledger, 'early-2');
    ledger.advanceReceipt(CHAT, 'wamid-ooo', 'read');
    ledger.advanceReceipt(CHAT, 'wamid-ooo', 'delivered');
    ledger.advanceReceipt(CHAT, 'wamid-ooo', 'delivered');
    ledger.advanceReceipt(CHAT, 'wamid-ooo', 'sent');
    expect(ledger.bufferedReceiptCount()).toBe(2);
    expect(ledger.accepted(id, attemptId, 'wamid-ooo')?.state).toBe('read');
    // Receipts after acceptance never move it backwards, however often they repeat.
    expect(ledger.advanceReceipt(CHAT, 'wamid-ooo', 'delivered')).toBeUndefined();
    expect(ledger.advanceReceipt(CHAT, 'wamid-ooo', 'read')).toBeUndefined();
    expect(ledger.getIntent(id)?.state).toBe('read');
  });

  it('a read receipt outranks an early provider failure; a failure alone fails the send', () => {
    const ledger = store(dbPath()).getSendLedger();
    const a = inFlight(ledger, 'early-3');
    ledger.deliveryFailed(CHAT, 'wamid-a');
    ledger.advanceReceipt(CHAT, 'wamid-a', 'read');
    expect(ledger.accepted(a.id, a.attemptId, 'wamid-a')?.state).toBe('read');

    const b = inFlight(ledger, 'early-4');
    ledger.advanceReceipt(CHAT, 'wamid-b', 'delivered');
    ledger.deliveryFailed(CHAT, 'wamid-b');
    expect(ledger.accepted(b.id, b.attemptId, 'wamid-b')?.state).toBe('failed');
    expect(ledger.getEvents(b.id).map((e) => e.reason)).toContain('provider_delivery_failed_buffered');
  });

  it('applies buffered receipts on late acceptance after a lease sweep', () => {
    const ledger = store(dbPath()).getSendLedger();
    const { id, attemptId } = inFlight(ledger, 'late-1', 1_000);
    ledger.recoverInterrupted(60_000);
    expect(ledger.getIntent(id)?.state).toBe('uncertain');
    ledger.advanceReceipt(CHAT, 'wamid-late', 'delivered', 61_000);
    expect(ledger.accepted(id, attemptId, 'wamid-late', 62_000)?.state).toBe('delivered');
  });

  it('survives a restart: a receipt buffered by one process is applied after the next one accepts', () => {
    const path = dbPath();
    const first = store(path);
    const { id, attemptId } = inFlight(first.getSendLedger(), 'restart-1');
    first.getSendLedger().advanceReceipt(CHAT, 'wamid-restart', 'delivered');
    first.close();
    const ledger = store(path).getSendLedger();
    expect(ledger.bufferedReceiptCount()).toBe(1);
    expect(ledger.accepted(id, attemptId, 'wamid-restart')?.state).toBe('delivered');
  });

  it('the repair sweep applies receipts whose native id arrived by another path and expires strays', () => {
    const path = dbPath();
    const s = store(path);
    const ledger = s.getSendLedger();
    const { id } = inFlight(ledger, 'repair-1', 1_000);
    ledger.advanceReceipt(CHAT, 'wamid-repair', 'read', 2_000);
    ledger.advanceReceipt(CHAT, 'wamid-stray', 'delivered', 2_000);
    // Another writer records the native id without draining the buffer.
    const writer = new Database(path);
    try {
      writer.prepare("UPDATE send_intents SET state='accepted', native_message_id=? WHERE id=?").run('wamid-repair', id);
    } finally {
      writer.close();
    }
    const first = ledger.repairReceiptBuffer(3_000);
    expect(first).toEqual({ applied: 1, expired: 0 });
    expect(ledger.getIntent(id)?.state).toBe('read');
    expect(ledger.bufferedReceiptCount()).toBe(1);
    expect(ledger.repairReceiptBuffer(2_000 + RECEIPT_BUFFER_MAX_AGE_MS + 1)).toEqual({ applied: 0, expired: 1 });
    expect(ledger.bufferedReceiptCount()).toBe(0);
  });
});

describe('fault injection around the external effect (#210, AC-15)', () => {
  it('a failure before the network call retries; a crash after it stays uncertain and is never resent', async () => {
    const path = dbPath();
    const s = store(path);
    let calls = 0;
    const svc = new SendIntentService({
      memoryStore: s,
      sendText: async () => { calls++; return { messageId: 'never' }; }
    });
    const ledger = s.getSendLedger();
    const t0 = Date.now();

    // Before the effect: the attempt is fenced pre-network and goes back to the queue.
    const before = ledger.createIntent(input('fault-before'), t0);
    const claimedBefore = ledger.claim(before.id, 'w', t0, 30_000);
    if (!claimedBefore) throw new Error('Expected claim');
    expect(ledger.preSendFailure(before.id, claimedBefore.attempt.id, t0 + 1, 3, t0)?.state).toBe('queued');

    // After the effect: the process dies with no answer recorded.
    const after = inFlight(ledger, 'fault-after', t0);
    // A receipt for a native id nobody recorded cannot be tied to the send; it waits.
    svc.receipt(CHAT, 'wamid-unknown', 'delivered');

    for (const at of [t0 + 40_000, t0 + 120_000, t0 + 600_000]) await svc.dispatchDue(at);
    expect(ledger.getIntent(after.id)?.state).toBe('uncertain');
    expect(ledger.getAttempts(after.id)).toHaveLength(1);
    // Only the pre-network intent was sent again.
    expect(calls).toBe(1);
    expect(ledger.getIntent(before.id)?.state).toBe('accepted');
  });
});
