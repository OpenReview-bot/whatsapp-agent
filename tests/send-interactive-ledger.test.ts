import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { SendLedger, type SendInteractiveIntentInput } from '../src/domain/send-ledger';
import { resolveRetentionPolicy } from '../src/persistence/retention-policy';
import { runRetentionSweep } from '../src/persistence/retention-sweep';
import { INTERACTIVE_PROMPT_TTL_MS } from '../src/domain/interactive-message';

const sentAt = 1700000000100;
const jid = '201000001234@s.whatsapp.net';
const transportAccountId = '123456789';
const recipient = { brandId: 'brand', jid, aliasId: 'alias', contactId: 'contact', rawContactId: 'raw', identityVersion: 1 };
const payload = { kind: 'buttons' as const, body: 'Select a color', buttons: [{ id: 'green', title: 'Green' }] };
const input: SendInteractiveIntentInput = {
  sourceKind: 'ui', sourceId: 'owner-request', sourceRevision: 1, actionKind: 'interactive',
  text: payload.body, chatId: jid, interactive: payload, transportAccountId, recipientBinding: recipient, policyRevision: 1
};
const reply = { nativePromptId: 'wamid.prompt', transportAccountId, recipient, receivedAt: sentAt + 3000,
  providerTimestamp: sentAt + 2900, tap: { tapKind: 'button_reply' as const, selectedId: 'green', selectedTitle: 'Echo' } };

function accept(ledger: SendLedger, data = input, nativeId = reply.nativePromptId, at = sentAt) {
  const intent = ledger.createIntent(data, at - 500);
  const claimed = ledger.claim(intent.id, 'worker', at - 400);
  if (!claimed || !ledger.tryMarkNetworkStarted(intent.id, claimed.attempt.id, at - 300)) throw new Error('claim failed');
  ledger.accepted(intent.id, claimed.attempt.id, nativeId, at);
  return intent.id;
}

describe('interactive send ledger', () => {
  test('uses canonical scope and consumes once across connection-independent ledger instances', () => {
    using db = new Database(':memory:');
    const ledger = new SendLedger(db);
    const id = accept(ledger);
    expect(new SendLedger(db).consumeInteractiveReply(reply)).toMatchObject({ status: 'matched', selectedTitle: 'Green', promptIntentId: id });
    expect(ledger.consumeInteractiveReply(reply)).toBeUndefined();
  });
  test('rejects wrong account, brand, recipient version, old timestamps and unoffered choices without consuming', () => {
    using db = new Database(':memory:');
    const ledger = new SendLedger(db);
    accept(ledger);
    expect(ledger.consumeInteractiveReply({ ...reply, transportAccountId: '44444' })).toBeUndefined();
    expect(ledger.consumeInteractiveReply({ ...reply, recipient: { ...recipient, brandId: 'other-brand' } })).toBeUndefined();
    expect(ledger.consumeInteractiveReply({ ...reply, recipient: { ...recipient, identityVersion: 2 } })).toBeUndefined();
    expect(ledger.consumeInteractiveReply({ ...reply, providerTimestamp: sentAt - 1000 })).toBeUndefined();
    expect(ledger.consumeInteractiveReply({ ...reply, tap: { ...reply.tap, selectedId: 'yellow' } })).toBeUndefined();
    expect(ledger.consumeInteractiveReply(reply)?.status).toBe('matched');
  });
  test('uses accepted time rather than the mutable updated timestamp', () => {
    using db = new Database(':memory:');
    const ledger = new SendLedger(db);
    const id = accept(ledger);
    const afterExpiry = sentAt + INTERACTIVE_PROMPT_TTL_MS;
    db.run("UPDATE send_intents SET state='read',updated_at=? WHERE id=?", [afterExpiry, id]);
    expect(ledger.consumeInteractiveReply({ ...reply, receivedAt: afterExpiry, providerTimestamp: afterExpiry })).toBeUndefined();
  });
  test('retention erases the prompt but preserves the ledger identity and cannot refill it', () => {
    using db = new Database(':memory:');
    const ledger = new SendLedger(db);
    const id = accept(ledger);
    const now = sentAt + 40 * INTERACTIVE_PROMPT_TTL_MS;
    runRetentionSweep(db, resolveRetentionPolicy({}), { now });
    const retained = ledger.getIntent(id);
    expect(retained).toMatchObject({ text: '', payloadRedactedAt: now });
    expect(retained?.interactive).toBeUndefined();
    expect(retained?.transportAccountId).toBeUndefined();
    expect(ledger.createIntentWithStatus(input, now).created).toBe(false);
    expect(ledger.consumeInteractiveReply(reply)).toBeUndefined();
  });
  test('rejects a superseded prompt and an ambiguous duplicated native id', () => {
    using db = new Database(':memory:');
    const ledger = new SendLedger(db);
    accept(ledger);
    accept(ledger, { ...input, sourceRevision: 2 }, 'wamid.new', sentAt + 1000);
    expect(ledger.consumeInteractiveReply(reply)).toBeUndefined();
    accept(ledger, { ...input, sourceRevision: 3 }, 'wamid.new', sentAt + 1500);
    expect(ledger.consumeInteractiveReply({ ...reply, nativePromptId: 'wamid.new' })).toBeUndefined();
  });
});

test('an interactive intent cannot fall through to plain-text delivery', async () => {
  const store = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  try {
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: store,
      sendText: async () => {
        calls += 1;
        return { messageId: 'wamid.unexpected' };
      }
    });
    const intent = store.getSendLedger().createIntent(input);
    const result = await service.dispatch(intent.id);
    expect(calls).toBe(0);
    expect(result.intent.state).toBe('failed');
  } finally {
    store.close();
  }
});
