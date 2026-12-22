import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/domain/db';
import { MemoryStore } from '../src/domain/memory-store';
import { attachClaimGateTraces } from '../src/domain/rule-trace-pairing';
import {
  pairHistoricalClaimTraces,
  runClaimGateBackfill,
  claimBackfillStatus,
  type ClaimBackfillCandidate,
} from '../src/domain/claim-gate-backfill';
import type { AgentDraft, ChatMessage, ClaimGateTrace } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #320 remainder (named exclusion in the message-persistence PR): sent replies from before
// claim-gate traces were stored beside messages carry no verdict, while the drafts of those
// turns still hold the gate record. The backfill joins a historical trace to a sent message
// only where the pairing is provable — exact replyToId, exact sent-text match, or the
// order-based pairing with a single pending turn — and refuses every ambiguous pair.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempMemory(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), 'claim-backfill-'));
  dirs.push(dir);
  return new MemoryStore({ dataDir: dir });
}

const verifiedTrace: ClaimGateTrace = {
  claims: ['500 EGP'], unverified: [], evidence: ['catalog:SKU-1'],
  records: [{ claim: '500 EGP', kind: 'amount', value: 500, currency: 'EGP', verdict: 'verified', source: 'catalog:SKU-1' }],
};
const blockedTrace: ClaimGateTrace = {
  claims: ['3000 EGP'], unverified: ['3000 EGP'], evidence: ['catalog:SKU-1'],
  records: [{ claim: '3000 EGP', kind: 'amount', value: 3000, currency: 'EGP', verdict: 'unverified' }],
};

let clock = 1000;
function msg(id: string, isFromMe: boolean, text: string, replyToId?: string): ChatMessage {
  clock += 1000;
  return {
    id, chatId: 'chat-a', sender: isFromMe ? 'me' : 'customer', text,
    timestamp: clock, isFromMe, type: 'text', ...(replyToId ? { replyToId } : {}),
  };
}

function candidate(inboundMessageId: string, trace: ClaimGateTrace, proposedReply: string, extra: Partial<ClaimBackfillCandidate> = {}): ClaimBackfillCandidate {
  return {
    draftId: `draft-${inboundMessageId}`, chatId: 'chat-a', inboundMessageId, trace,
    proposedReply, status: 'sent', createdAt: 5000, ...extra,
  };
}

describe('historical claim-trace pairing (#320 backfill)', () => {
  it('pairs by exact replyToId even when the owner edited the text before sending', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, 'السعر 500 جنيه يا فندم', 'in1')];
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], new Map());
    expect(result.paired).toEqual([{ inboundMessageId: 'in1', messageId: 'out1', proof: 'reply_to', trace: verifiedTrace, createdAt: 5000 }]);
    expect(result.ambiguous).toEqual([]);
    expect(result.unpaired).toEqual([]);
  });

  it('pairs by exact sent-text match when the reply names no inbound', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP')];
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], new Map());
    expect(result.paired[0]?.proof).toBe('text_match');
  });

  it('pairs order-based only when a single turn is pending', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, 'تمام، لحظة واحدة')];
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, 'draft text')], new Map());
    expect(result.paired[0]?.proof).toBe('order');
  });

  it('refuses order pairing when two turns are pending: ambiguous, never guessed', () => {
    const messages = [
      msg('in1', false, 'بكام؟'), msg('in2', false, 'والتوصيل؟'),
      msg('out1', true, 'رد أول'), msg('out2', true, 'رد تاني'),
    ];
    const result = pairHistoricalClaimTraces(messages, [
      candidate('in1', verifiedTrace, 'draft one'), candidate('in2', blockedTrace, 'draft two'),
    ], new Map());
    expect(result.paired).toEqual([]);
    expect(result.ambiguous.map((a) => a.inboundMessageId).toSorted()).toEqual(['in1', 'in2']);
    expect(result.ambiguous[0]?.reason).toBe('multiple_pending_turns');
  });

  it('refuses a turn carrying two different historical traces', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')];
    const result = pairHistoricalClaimTraces(messages, [
      candidate('in1', verifiedTrace, '500 EGP'),
      candidate('in1', blockedTrace, '3000 EGP', { draftId: 'draft-in1-b' }),
    ], new Map());
    expect(result.paired).toEqual([]);
    expect(result.ambiguous).toEqual([{ inboundMessageId: 'in1', reason: 'multiple_traces_for_turn' }]);
  });

  it('deduplicates identical traces from re-drafts of the same turn', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')];
    const result = pairHistoricalClaimTraces(messages, [
      candidate('in1', verifiedTrace, '500 EGP'),
      candidate('in1', verifiedTrace, '500 EGP', { draftId: 'draft-in1-b', createdAt: 6000 }),
    ], new Map());
    expect(result.paired).toHaveLength(1);
    expect(result.paired[0]?.createdAt).toBe(6000);
  });

  it('never overwrites a live-persisted trace that disagrees with the draft copy', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')];
    const existing = new Map([['in1', blockedTrace]]);
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], existing);
    expect(result.paired).toEqual([]);
    expect(result.ambiguous[0]?.reason).toBe('conflicts_with_existing_trace');
  });

  it('counts an agreeing existing trace as already present (idempotent re-run)', () => {
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')];
    const existing = new Map([['in1', verifiedTrace]]);
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], existing);
    expect(result.alreadyPresent).toEqual(['in1']);
    expect(result.paired).toEqual([]);
  });

  it('leaves a turn with no sent reply unpaired, and a missing inbound unpaired', () => {
    const messages = [msg('in1', false, 'بكام؟')];
    const result = pairHistoricalClaimTraces(messages, [
      candidate('in1', verifiedTrace, '500 EGP'),
      candidate('in-gone', blockedTrace, '3000 EGP'),
    ], new Map());
    expect(result.unpaired.toSorted((a, b) => a.inboundMessageId.localeCompare(b.inboundMessageId))).toEqual([
      { inboundMessageId: 'in-gone', reason: 'inbound_not_in_history' },
      { inboundMessageId: 'in1', reason: 'no_sent_reply' },
    ]);
  });

  it('refuses when two sent replies answer the same inbound and neither matches the draft text', () => {
    const messages = [
      msg('in1', false, 'بكام؟'),
      msg('out1', true, 'أهلاً بيك', 'in1'), msg('out2', true, '500 جنيه', 'in1'),
    ];
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], new Map());
    expect(result.paired).toEqual([]);
    expect(result.ambiguous[0]?.reason).toBe('multiple_replies_to_turn');
  });

  it('disambiguates multiple replies to one inbound by the exact draft text', () => {
    const messages = [
      msg('in1', false, 'بكام؟'),
      msg('out1', true, 'أهلاً بيك', 'in1'), msg('out2', true, '500 EGP', 'in1'),
    ];
    const result = pairHistoricalClaimTraces(messages, [candidate('in1', verifiedTrace, '500 EGP')], new Map());
    expect(result.paired).toEqual([{ inboundMessageId: 'in1', messageId: 'out2', proof: 'reply_to_text', trace: verifiedTrace, createdAt: 5000 }]);
  });
});

function seedDraft(store: MemoryStore, draft: Partial<AgentDraft> & { id: string; chatId: string; incomingMessageId: string }) {
  store.saveDraft({
    incomingText: 'بكام؟', proposedReply: '500 EGP', reasoning: 'gate held it', confidence: 0.9,
    status: 'sent', createdAt: 5000, claimGate: verifiedTrace, ...draft,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countsOf(value: unknown): { paired: number; written: number; alreadyPresent: number } {
  if (!isRecord(value) || !isRecord(value.counts)) throw new Error('Expected a backfill report with counts');
  const { paired, written, alreadyPresent } = value.counts;
  if (typeof paired !== 'number' || typeof written !== 'number' || typeof alreadyPresent !== 'number') {
    throw new Error('Expected numeric backfill counts');
  }
  return { paired, written, alreadyPresent };
}

function pendingCountsOf(value: unknown): { paired: number; written: number; alreadyPresent: number } {
  if (!isRecord(value)) throw new Error('Expected a backfill status');
  return countsOf(value.pending);
}

function lastRunActor(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.lastRun)) return undefined;
  return typeof value.lastRun.actor === 'string' ? value.lastRun.actor : undefined;
}

function seedChat(store: MemoryStore, chatId: string, messages: ChatMessage[]) {
  for (const message of messages) store.addMessage({ ...message, chatId });
}

describe('claim-gate backfill job (#320)', () => {
  it('dry-runs by default: reports pairs and writes nothing', () => {
    const store = tempMemory();
    seedChat(store, 'chat-a', [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')]);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1' });
    const report = runClaimGateBackfill(store, {});
    expect(report.dryRun).toBe(true);
    expect(report.counts.paired).toBe(1);
    expect(report.counts.written).toBe(0);
    expect(store.getClaimGateTraces('chat-a').size).toBe(0);
    store.close();
  });

  it('apply writes the trace so the sent message renders its verdict; re-run is idempotent', () => {
    const store = tempMemory();
    const messages = [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')];
    seedChat(store, 'chat-a', messages);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1' });
    const first = runClaimGateBackfill(store, { dryRun: false, actor: 'test' });
    expect(first.counts.written).toBe(1);
    const attached = attachClaimGateTraces(store.getMessages('chat-a', 10), store.getClaimGateTraces('chat-a'));
    expect(attached.find((m) => m.id === 'out1')?.claimGate).toEqual(verifiedTrace);
    const second = runClaimGateBackfill(store, { dryRun: false, actor: 'test' });
    expect(second.counts.written).toBe(0);
    expect(second.counts.alreadyPresent).toBe(1);
    expect(second.counts.paired).toBe(0);
    store.close();
  });

  it('counts drafts that never sent as ineligible, never pairing their traces', () => {
    const store = tempMemory();
    seedChat(store, 'chat-a', [msg('in1', false, 'بكام؟'), msg('out1', true, 'رد يدوي', 'in1')]);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1', status: 'rejected' });
    const report = runClaimGateBackfill(store, { dryRun: false });
    expect(report.counts.ineligible).toBe(1);
    expect(report.counts.written).toBe(0);
    expect(store.getClaimGateTraces('chat-a').size).toBe(0);
    store.close();
  });

  it('processes chats in bounded cursor batches and resumes where it stopped', () => {
    const store = tempMemory();
    for (const chatId of ['chat-a', 'chat-b', 'chat-c']) {
      seedChat(store, chatId, [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')]);
      seedDraft(store, { id: `d-${chatId}`, chatId, incomingMessageId: `${chatId}-in1` });
      // Draft inbound ids are per-chat unique in production; align the seeded message id.
      store.addMessage({ ...msg(`${chatId}-in1`, false, 'بكام؟'), chatId });
      store.addMessage({ ...msg(`${chatId}-out1`, true, '500 EGP', `${chatId}-in1`), chatId });
    }
    const first = runClaimGateBackfill(store, { dryRun: false, batchSize: 2 });
    expect(first.counts.chatsScanned).toBe(2);
    expect(first.done).toBe(false);
    expect(first.nextCursor).toBe('chat-b');
    const second = runClaimGateBackfill(store, { dryRun: false, batchSize: 2, cursor: first.nextCursor });
    expect(second.counts.chatsScanned).toBe(1);
    expect(second.done).toBe(true);
    expect(second.nextCursor).toBeUndefined();
    store.close();
  });

  it('records every run in the audit ledger and reports status', () => {
    const store = tempMemory();
    seedChat(store, 'chat-a', [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')]);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1' });
    runClaimGateBackfill(store, { dryRun: false, actor: 'test' });
    const status = claimBackfillStatus(store);
    expect(status.lastRun?.actor).toBe('test');
    expect(status.lastRun?.counts.written).toBe(1);
    expect(status.pending.counts.alreadyPresent).toBe(1);
    expect(status.pending.counts.paired).toBe(0);
    store.close();
  });

  it('exposes the job over MCP with confirm-gated apply', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const { createWhatsAppMcpServer } = await import('../src/mcp/server');
    const { ModeratorAgent } = await import('../src/ai/moderator-agent');
    const { GeminiClient } = await import('../src/ai/gemini-client');
    const { WhatsAppSocketClient } = await import('../src/transport/whatsapp-socket');
    const store = tempMemory();
    seedChat(store, 'chat-a', [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')]);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1' });
    const server = createWhatsAppMcpServer({
      memoryStore: store,
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), store),
      whatsappClient: new WhatsAppSocketClient(),
    });
    const client = new Client({ name: 'claim-backfill-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
      const item = response.content[0];
      if (item?.type !== 'text') throw new Error('Expected MCP text content');
      return { isError: response.isError === true, text: item.text };
    };
    try {
      let refusal = '';
      try {
        const refused = await call('whatsapp_backfill_claim_traces', { dryRun: false });
        refusal = refused.isError ? refused.text : '';
      } catch (err) {
        refusal = err instanceof Error ? err.message : String(err);
      }
      expect(refusal).toContain('confirm: true is required');
      const dry = await call('whatsapp_backfill_claim_traces', {});
      expect(countsOf(JSON.parse(dry.text))).toMatchObject({ paired: 1, written: 0 });
      const applied = await call('whatsapp_backfill_claim_traces', { dryRun: false, confirm: true });
      expect(countsOf(JSON.parse(applied.text)).written).toBe(1);
      const status = await call('whatsapp_claim_backfill_status', {});
      expect(lastRunActor(JSON.parse(status.text))).toBe('mcp');
    } finally {
      await client.close();
      store.close();
    }
  });

  it('exposes the job over REST with confirm-gated apply and a status surface', async () => {
    const { Hono } = await import('hono');
    const { registerClaimBackfillRoutes } = await import('../src/server/claim-backfill-routes');
    const store = tempMemory();
    seedChat(store, 'chat-a', [msg('in1', false, 'بكام؟'), msg('out1', true, '500 EGP', 'in1')]);
    seedDraft(store, { id: 'd1', chatId: 'chat-a', incomingMessageId: 'in1' });
    const app = new Hono();
    registerClaimBackfillRoutes(app, { memoryStore: store });
    const refused = await app.request('/api/claims/backfill', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false }),
    });
    expect(refused.status).toBe(400);
    const dry = await app.request('/api/claims/backfill', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(dry.status).toBe(200);
    expect(countsOf(await dry.json()).paired).toBe(1);
    const applied = await app.request('/api/claims/backfill', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false, confirm: true }),
    });
    expect(countsOf(await applied.json()).written).toBe(1);
    const status = await app.request('/api/claims/backfill/status');
    expect(status.status).toBe(200);
    expect(pendingCountsOf(await status.json()).alreadyPresent).toBe(1);
    store.close();
  });

  it('records schema version 11 for memory.core', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claim-backfill-schema-'));
    dirs.push(dir);
    const store = new SqliteStore({ dbPath: join(dir, 'store.sqlite') });
    expect(store.listClaimGateDrafts()).toEqual([]);
    expect(store.getLatestClaimBackfillRun()).toBeUndefined();
    store.close();
  });
});
