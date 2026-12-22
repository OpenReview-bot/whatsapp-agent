import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { testDataDir } from './helpers/test-data-dir';
import { MemoryStore } from '../src/domain/memory-store';
import {
  DraftOutcomeStore,
  computeEditRatio,
  ensureDraftOutcomesSchema,
  wilsonLowerBound,
} from '../src/domain/draft-outcomes';
import { CONTACT_DATA_INVENTORY } from '../src/persistence/data-subject/inventory';
import { SQLITE_TABLES } from '../src/persistence/postgres/sqlite-import';
import { getAllMigrationStatements } from '../src/persistence/postgres/migrate';
import { chatsExtendedTools } from '../src/mcp/tools/chats-extended';
import { isRecord } from '../src/domain/sqlite-values';
import { createApiServer } from '../src/server/api';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import type { AgentDraft } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201000000001@s.whatsapp.net';
const CHAT_B = '201000000002@s.whatsapp.net';
const T0 = 1_700_000_000_000;

function draft(over: Partial<AgentDraft> = {}): AgentDraft {
  return {
    id: 'draft_1',
    chatId: CHAT,
    incomingMessageId: 'in-1',
    incomingText: 'price?',
    proposedReply: 'The price is 100.',
    reasoning: 'test',
    confidence: 0.9,
    status: 'pending',
    createdAt: T0,
    intent: 'general_faq',
    gate: { action: 'draft', reason: 'approval_required', matchedRuleId: 'faq', minConfidence: 0.75, agentMode: 'copilot' },
    ...over,
  };
}

describe('#297 draft outcome recording', () => {
  it('computes a normalized edit ratio', () => {
    expect(computeEditRatio('same text', 'same text')).toBe(0);
    expect(computeEditRatio('  padded  ', 'padded')).toBe(0);
    expect(computeEditRatio('aaaa', 'bbbb')).toBe(1);
    const partial = computeEditRatio('The price is 100.', 'The price is 120.');
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(0.3);
    expect(computeEditRatio('', 'new')).toBe(1);
    // Long texts take the bounded token path and stay in range.
    const long = computeEditRatio('word '.repeat(2000), 'word '.repeat(1000) + 'other '.repeat(1000));
    expect(long).toBeGreaterThan(0.3);
    expect(long).toBeLessThanOrEqual(1);
  });

  it('computes the Wilson lower bound', () => {
    expect(wilsonLowerBound(0, 0)).toBe(0);
    expect(wilsonLowerBound(50, 50)).toBeGreaterThan(0.92);
    expect(wilsonLowerBound(50, 50)).toBeLessThan(0.94);
    expect(wilsonLowerBound(5, 10)).toBeLessThan(0.5);
    expect(wilsonLowerBound(90, 100)).toBeGreaterThan(wilsonLowerBound(9, 10));
  });

  it('appends decision and owner outcome rows once, first outcome wins', () => {
    const db = new Database(':memory:');
    ensureDraftOutcomesSchema(db);
    const store = new DraftOutcomeStore(db);
    const decision = {
      decisionKey: 'draft_1', draftId: 'draft_1', brandId: 'default', chatId: CHAT,
      inboundMessageId: 'in-1', intent: 'general_faq', modelConfidence: 0.9,
      gateAction: 'draft', gateReason: 'approval_required', matchedRuleId: 'faq',
      minConfidence: 0.75, agentMode: 'copilot', decidedAt: T0,
    };
    expect(store.recordDecision(decision)).toBe(true);
    expect(store.recordDecision(decision)).toBe(false);
    expect(store.recordOwnerOutcome({ decisionKey: 'draft_1', outcome: 'accepted_edited', editRatio: 0.2, source: 'test', decidedAt: T0 + 1000 })).toBe(true);
    expect(store.recordOwnerOutcome({ decisionKey: 'draft_1', outcome: 'rejected', source: 'test', decidedAt: T0 + 2000 })).toBe(false);
    const events = store.listEvents('draft_1');
    expect(events.map((e) => e.kind)).toEqual(['decision', 'owner_outcome']);
    expect(events[1]?.outcome).toBe('accepted_edited');
    db.close();
  });

  it('builds accuracy-by-confidence buckets with coverage and threshold error', () => {
    const db = new Database(':memory:');
    ensureDraftOutcomesSchema(db);
    const store = new DraftOutcomeStore(db);
    // 10 decided drafts at 0.9: 8 as-is, 1 edited, 1 rejected.
    for (let i = 0; i < 10; i++) {
      store.recordDecision({
        decisionKey: `d${i}`, draftId: `d${i}`, brandId: 'default', chatId: CHAT,
        inboundMessageId: `in-${i}`, intent: 'general_faq', modelConfidence: 0.9,
        gateAction: 'draft', gateReason: 'approval_required', decidedAt: T0 + i,
      });
      store.recordOwnerOutcome({
        decisionKey: `d${i}`, outcome: i < 8 ? 'accepted_as_is' : i === 8 ? 'accepted_edited' : 'rejected',
        editRatio: i === 8 ? 0.1 : 0, source: 'test', decidedAt: T0 + 100 + i,
      });
    }
    // One expired draft, one tool draft, one deterministic draft: counted, never bucketed.
    store.recordDecision({ decisionKey: 'dx', draftId: 'dx', brandId: 'default', chatId: CHAT, inboundMessageId: 'inx', intent: 'general_faq', modelConfidence: 0.9, gateAction: 'draft', gateReason: 'held', decidedAt: T0 });
    store.recordOwnerOutcome({ decisionKey: 'dx', outcome: 'expired', source: 'test', decidedAt: T0 + 5 });
    store.recordDecision({ decisionKey: 'dt', draftId: 'dt', brandId: 'default', chatId: CHAT, inboundMessageId: 'int', intent: 'external_tool_action', modelConfidence: 0.9, gateAction: 'draft', gateReason: 'tool_approval_required', features: { toolDraft: true }, decidedAt: T0 });
    store.recordOwnerOutcome({ decisionKey: 'dt', outcome: 'accepted_as_is', source: 'test', decidedAt: T0 + 5 });
    // Two auto-sent decisions for coverage.
    for (let i = 0; i < 2; i++) {
      store.recordDecision({ decisionKey: `auto:${CHAT}:a${i}`, brandId: 'default', chatId: CHAT, inboundMessageId: `a${i}`, intent: 'greeting', modelConfidence: 0.95, gateAction: 'reply', gateReason: 'rule_allowed', decidedAt: T0 + i });
      store.recordOwnerOutcome({ decisionKey: `auto:${CHAT}:a${i}`, outcome: 'auto_sent', source: 'test', decidedAt: T0 + 50 + i });
    }
    const report = store.calibration({ brandId: 'default', threshold: 0.75, now: T0 + 10_000 });
    expect(report.totals.decided).toBe(10);
    expect(report.totals.expired).toBe(1);
    expect(report.totals.toolDrafts).toBe(1);
    expect(report.totals.autoSent).toBe(2);
    expect(report.coverage).toBeCloseTo(2 / 14, 5);
    expect(report.acceptanceRate).toBeCloseTo(0.8, 5);
    expect(report.estimatedErrorAtThreshold?.rate).toBeCloseTo(0.2, 5);
    const faq = report.intents.find((row) => row.intent === 'general_faq');
    expect(faq?.decided).toBe(10);
    expect(faq?.calibrationReady).toBe(false);
    const bucket = faq?.buckets.find((b) => b.min === 0.9);
    expect(bucket?.decided).toBe(10);
    expect(bucket?.acceptanceRate).toBeCloseTo(0.8, 5);
    expect(bucket?.wilsonLowerBound).toBeLessThan(0.8);
    db.close();
  });

  it('joins customer outcomes to the right send and chat only', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memory.saveDraft(draft());
    const ledger = memory.getSendLedger();
    const approved = ledger.approveDraft('draft_1', 'The price is 100.', 1, T0 + 1000);
    expect(approved.created).toBe(true);
    if (!approved.intent) throw new Error('approval created no intent');
    const intentId = approved.intent.id;
    const claim = ledger.claim(intentId, 'test', T0 + 1100);
    if (!claim) throw new Error('claim failed');
    ledger.accepted(intentId, claim.attempt.id, 'wa-out-1', T0 + 1200);
    // A reply in another chat and an earlier reply in this chat must not join.
    memory.addMessage({ id: 'early', chatId: CHAT, sender: CHAT, text: 'before', timestamp: T0 + 500, isFromMe: false, type: 'text' });
    memory.addMessage({ id: 'other', chatId: CHAT_B, sender: CHAT_B, text: 'elsewhere', timestamp: T0 + 2000, isFromMe: false, type: 'text' });
    memory.addMessage({ id: 'reply-1', chatId: CHAT, sender: CHAT, text: 'thanks', timestamp: T0 + 3000, isFromMe: false, type: 'text' });
    const swept = memory.sweepDraftCustomerOutcomes(T0 + 4000);
    expect(swept.recorded).toBe(1);
    const events = memory.getDraftOutcomeStore().listEvents('draft_1');
    const customer = events.find((e) => e.kind === 'customer_outcome');
    expect(customer?.outcome).toBe('customer_replied');
    expect(customer?.replyLatencyMs).toBe(1800);
    memory.close();
  });

  it('records read-no-reply only after the observation window closes', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memory.saveDraft(draft({ id: 'draft_2', incomingMessageId: 'in-2' }));
    const ledger = memory.getSendLedger();
    const approved = ledger.approveDraft('draft_2', 'The price is 100.', 1, T0 + 1000);
    if (!approved.intent) throw new Error('approval created no intent');
    const claim = ledger.claim(approved.intent.id, 'test', T0 + 1100);
    if (!claim) throw new Error('claim failed');
    ledger.accepted(approved.intent.id, claim.attempt.id, 'wa-out-2', T0 + 1200);
    memory.addMessage({ id: 'wa-out-2', chatId: CHAT, sender: 'me', text: 'The price is 100.', timestamp: T0 + 1200, isFromMe: true, type: 'text', status: 'read' });
    expect(memory.sweepDraftCustomerOutcomes(T0 + 2000).recorded).toBe(0);
    const later = memory.sweepDraftCustomerOutcomes(T0 + 1200 + 73 * 60 * 60 * 1000);
    expect(later.recorded).toBe(1);
    const customer = memory.getDraftOutcomeStore().listEvents('draft_2').find((e) => e.kind === 'customer_outcome');
    expect(customer?.outcome).toBe('read_no_reply');
    memory.close();
  });

  it('records owner outcomes through the draft lifecycle choke points', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memory.saveDraft(draft({ id: 'draft_rej', incomingMessageId: 'in-r' }));
    memory.updateDraftStatus('draft_rej', 'rejected');
    memory.saveDraft(draft({ id: 'draft_exp', incomingMessageId: 'in-e', expiresAt: T0 + 10 }));
    memory.expirePendingDrafts(T0 + 20);
    memory.saveDraft(draft({ id: 'draft_edit', incomingMessageId: 'in-ed' }));
    memory.getSendLedger().approveDraft('draft_edit', 'The price is 120, friend.', 1, T0 + 30);
    // A repeated approval records nothing twice.
    memory.getSendLedger().approveDraft('draft_edit', 'The price is 120, friend.', 1, T0 + 40);
    const store = memory.getDraftOutcomeStore();
    expect(store.listEvents('draft_rej').find((e) => e.kind === 'owner_outcome')?.outcome).toBe('rejected');
    expect(store.listEvents('draft_exp').find((e) => e.kind === 'owner_outcome')?.outcome).toBe('expired');
    const edited = store.listEvents('draft_edit').filter((e) => e.kind === 'owner_outcome');
    expect(edited).toHaveLength(1);
    expect(edited[0]?.outcome).toBe('accepted_edited');
    expect(edited[0]?.editRatio).toBeGreaterThan(0);
    expect(edited[0]?.sendIntentId).toBeTruthy();
    // The decision row carries the gate features recorded at draft creation.
    const decision = store.listEvents('draft_edit').find((e) => e.kind === 'decision');
    expect(decision?.intent).toBe('general_faq');
    expect(decision?.gateReason).toBe('approval_required');
    expect(decision?.modelConfidence).toBe(0.9);
    memory.close();
  });

  it('records auto_sent when an autopilot send is accepted by the transport', () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memory.recordDraftDecisionOutcome({
      decisionKey: `auto:${CHAT}:in-auto`, brandId: 'default', chatId: CHAT, inboundMessageId: 'in-auto',
      intent: 'greeting', modelConfidence: 0.95, gateAction: 'reply', gateReason: 'rule_allowed',
      matchedRuleId: 'greeting', minConfidence: 0.75, agentMode: 'autopilot', decidedAt: T0,
    });
    const ledger = memory.getSendLedger();
    const intent = ledger.createIntent({
      sourceKind: 'autopilot', sourceId: `${CHAT}:in-auto:part-1-of-1`, sourceRevision: 1,
      actionKind: 'text', chatId: CHAT, text: 'Hello!', replyToMessageId: 'in-auto', policyRevision: 1,
    }, T0 + 100);
    const claim = ledger.claim(intent.id, 'test', T0 + 200);
    if (!claim) throw new Error('claim failed');
    ledger.accepted(intent.id, claim.attempt.id, 'wa-auto-1', T0 + 300);
    const owner = memory.getDraftOutcomeStore().listEvents(`auto:${CHAT}:in-auto`).find((e) => e.kind === 'owner_outcome');
    expect(owner?.outcome).toBe('auto_sent');
    expect(owner?.nativeMessageId).toBe('wa-auto-1');
    memory.close();
  });

  it('survives a restart on the same data directory', () => {
    const dir = testDataDir('draft-outcomes-restart');
    const first = new MemoryStore({ dataDir: dir });
    first.saveDraft(draft({ id: 'draft_durable' }));
    first.updateDraftStatus('draft_durable', 'rejected');
    first.close();
    const second = new MemoryStore({ dataDir: dir });
    const report = second.getDraftCalibration({ now: T0 + 5000 });
    expect(report.totals.decisions).toBe(1);
    expect(report.totals.rejected).toBe(1);
    second.close();
  });

  it('backfills a decision for a draft pending across the schema upgrade', () => {
    const dir = testDataDir('draft-outcomes-upgrade');
    const first = new MemoryStore({ dataDir: dir });
    first.saveDraft(draft({ id: 'draft_legacy', intent: undefined, gate: undefined }));
    first.close();
    // Simulate a pre-#297 database: no outcomes table, memory.core below v12.
    const raw = new Database(join(dir, 'fable_whatsapp.db'));
    raw.run("DELETE FROM schema_migrations WHERE store = 'memory.core' AND version = 12");
    raw.run('DROP TABLE draft_outcomes');
    raw.close();
    const second = new MemoryStore({ dataDir: dir });
    expect(second.getDraft('draft_legacy')?.proposedReply).toBe('The price is 100.');
    second.updateDraftStatus('draft_legacy', 'rejected');
    const events = second.getDraftOutcomeStore().listEvents('draft_legacy');
    expect(events.map((e) => e.kind)).toEqual(['decision', 'owner_outcome']);
    expect(events[1]?.outcome).toBe('rejected');
    second.close();
  });

  it('serves calibration over the API and MCP', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    memory.saveDraft(draft({ id: 'draft_api' }));
    memory.updateDraftStatus('draft_api', 'rejected');
    const whatsappClient = new WhatsAppSocketClient();
    whatsappClient.getState = () => ({ state: 'connected', updatedAt: Date.now() });
    const app = createApiServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory, {}),
      sse: new SSEBroadcaster(),
      whatsappClient,
    });
    const res = await app.request('/api/drafts/calibration?threshold=0.75');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    if (!isRecord(body) || !isRecord(body.totals)) throw new Error('calibration response malformed');
    expect(body.totals.rejected).toBe(1);
    const bad = await app.request('/api/drafts/calibration?threshold=2');
    expect(bad.status).toBe(400);
    // #297 slice 1b: the cockpit panel consumes this exact shape — every field
    // it renders must be present and typed, with the threshold echoed back.
    expect(body.threshold).toBe(0.75);
    expect(body.minSample).toBe(50);
    expect(body.coverage === null || typeof body.coverage === 'number').toBe(true);
    expect(body.acceptanceRate === null || typeof body.acceptanceRate === 'number').toBe(true);
    if (!isRecord(body.estimatedErrorAtThreshold)) throw new Error('threshold error missing');
    expect(typeof body.estimatedErrorAtThreshold.decided).toBe('number');
    expect(typeof body.estimatedErrorAtThreshold.errors).toBe('number');
    if (!Array.isArray(body.buckets) || body.buckets.length !== 9) throw new Error('buckets missing');
    for (const bucket of body.buckets) {
      if (!isRecord(bucket)) throw new Error('bucket malformed');
      for (const key of ['min', 'max', 'decided', 'acceptedAsIs', 'acceptedEdited', 'rejected', 'wilsonLowerBound']) {
        expect(typeof bucket[key]).toBe('number');
      }
      expect(bucket.acceptanceRate === null || typeof bucket.acceptanceRate === 'number').toBe(true);
    }
    if (!Array.isArray(body.intents)) throw new Error('intents missing');
    for (const intent of body.intents) {
      if (!isRecord(intent)) throw new Error('intent malformed');
      expect(typeof intent.intent).toBe('string');
      expect(typeof intent.calibrationReady).toBe('boolean');
      expect(typeof intent.wilsonLowerBound).toBe('number');
      if (!isRecord(intent.estimatedErrorAtThreshold)) throw new Error('intent threshold error missing');
    }
    const echoed = await app.request('/api/drafts/calibration?threshold=0.9');
    const echoedBody: unknown = await echoed.json();
    if (!isRecord(echoedBody)) throw new Error('echoed calibration malformed');
    expect(echoedBody.threshold).toBe(0.9);
    const status = await app.request('/api/status');
    const statusBody: unknown = await status.json();
    if (!isRecord(statusBody) || !isRecord(statusBody.draftOutcomes)) throw new Error('status response malformed');
    expect(statusBody.draftOutcomes.decisions).toBe(1);

    const tool = chatsExtendedTools.find((t) => t.name === 'whatsapp_get_draft_calibration');
    if (!tool) throw new Error('calibration MCP tool missing');
    const out: unknown = await tool.handler({}, {
      memoryStore: memory,
      whatsappClient: { getState: () => ({ state: 'connected', updatedAt: Date.now() }) },
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory, {}),
      getDelivery: () => { throw new Error('delivery unused in this test'); },
    });
    if (!isRecord(out) || !isRecord(out.totals)) throw new Error('MCP calibration output malformed');
    expect(out.totals.rejected).toBe(1);
    memory.close();
  });

  it('classifies the new table for data-subject erasure and PG parity', () => {
    expect(CONTACT_DATA_INVENTORY.draft_outcomes?.kind).toBe('contact');
    const spec = SQLITE_TABLES.find((t) => t.table === 'draft_outcomes');
    expect(spec).toBeTruthy();
    expect(spec?.columns).toContain('decision_key');
    const draftsSpec = SQLITE_TABLES.find((t) => t.table === 'drafts');
    expect(draftsSpec?.columns).toContain('intent');
    const statements = getAllMigrationStatements().join('\n');
    expect(statements).toContain('wa_agent.draft_outcomes');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS intent');
  });
});
