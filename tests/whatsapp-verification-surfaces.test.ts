import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { BroadcastComposer } from '../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../src/agent/broadcast-orchestrator';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import {
  WhatsAppVerificationService,
  type VerificationProbeResult,
  type WhatsAppVerificationProbe,
} from '../src/domain/whatsapp-verification';
import { registerCrmRoutes } from '../src/crm/crm-routes';
import { IdempotencyReceiptStore } from '../src/domain/idempotency-receipts';
import { registerVerificationRoutes } from '../src/server/verification-routes';
import { verificationTools } from '../src/mcp/tools/verification';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #493 surfaces: the send-ledger gate (fail queued with the surfaced
// not_on_whatsapp reason, never a transport call), broadcast preflight +
// dispatch recheck (skipped recipients with the reason surfaced), contact
// import preflight, and the operator API/MCP surfaces. Fail-safe holds on
// every surface: unknown proceeds.

const ON = '201000000001@s.whatsapp.net';
const OFF = '201000000002@s.whatsapp.net';
const T0 = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const stores: MemoryStore[] = [];
function makeStore(): MemoryStore {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

class FakeProbe implements WhatsAppVerificationProbe {
  readonly batches: string[][] = [];
  readonly answers = new Map<string, VerificationProbeResult>();
  failure: Error | undefined;

  async verifyBatch(phoneDigitsList: readonly string[]): Promise<ReadonlyMap<string, VerificationProbeResult>> {
    this.batches.push([...phoneDigitsList]);
    if (this.failure) throw this.failure;
    const out = new Map<string, VerificationProbeResult>();
    for (const digits of phoneDigitsList) {
      const answer = this.answers.get(digits);
      if (answer) out.set(digits, answer);
    }
    return out;
  }
}

function makeVerification(memory: MemoryStore, probe: FakeProbe, now: () => number = () => T0): WhatsAppVerificationService {
  return new WhatsAppVerificationService({
    store: memory.getWhatsAppVerificationStore(),
    probe,
    config: () => ({ enabled: true, positiveTtlMs: 30 * DAY, negativeTtlMs: 7 * DAY }),
    hasInboundHistory: (chatId) => memory.hasInboundMessage(chatId),
    now,
  });
}

function input(overrides: Partial<SendIntentInput> = {}): SendIntentInput {
  return {
    sourceKind: 'ui',
    sourceId: 'mutation-493',
    sourceRevision: 1,
    actionKind: 'text',
    chatId: OFF,
    text: 'Hello',
    policyRevision: 1,
    ...overrides,
  };
}

function seedInbound(memory: MemoryStore, chatId: string, name: string, at: number): void {
  memory.saveChat({
    id: chatId, name, phoneNumber: chatId.replace(/@.*/, ''),
    unreadCount: 0, lastMessage: 'Interested', lastTimestamp: at, isGroup: false, agentMode: 'autopilot',
  });
  memory.addMessage({
    id: `msg-${chatId}-1`, chatId, sender: chatId, senderName: name,
    text: 'Interested', timestamp: at, isFromMe: false, type: 'text',
  });
}

async function jsonRecord(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('Expected a JSON object response');
  return body;
}

describe('send-ledger verification gate (#493)', () => {
  it('fails the first send to a not-on-WhatsApp number queued, without a transport call', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    let transportCalls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      verification: makeVerification(memory, probe),
      sendText: async () => { transportCalls++; return { messageId: 'native-1' }; },
    });
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('failed');
    expect(transportCalls).toBe(0);
    const events = memory.getSendLedger().getEvents(result.intent.id);
    expect(events.map((event) => event.reason)).toContain('not_on_whatsapp');
  });

  it('sends when the number verifies, then proves the cache from the accepted send', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    probe.answers.set('201000000002', { exists: true });
    const verification = makeVerification(memory, probe);
    const service = new SendIntentService({
      memoryStore: memory,
      verification,
      sendText: async () => ({ messageId: 'native-1' }),
    });
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('accepted');
    expect(verification.peek(OFF)).toMatchObject({ status: 'on_whatsapp' });
    const second = await service.sendText(input({ sourceId: 'mutation-493-b', text: 'Again' }));
    expect(second.intent.state).toBe('accepted');
    expect(probe.batches).toHaveLength(1);
  });

  it('fails safe: a verification transport failure still sends', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    probe.failure = Object.assign(new Error('not connected'), { code: 'WHATSAPP_NOT_CONNECTED' });
    const service = new SendIntentService({
      memoryStore: memory,
      verification: makeVerification(memory, probe),
      sendText: async () => ({ messageId: 'native-1' }),
    });
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('accepted');
  });

  it('does not live-check a chat with inbound history', async () => {
    const memory = makeStore();
    seedInbound(memory, OFF, 'Sara', T0 - 1000);
    const probe = new FakeProbe();
    const service = new SendIntentService({
      memoryStore: memory,
      verification: makeVerification(memory, probe),
      sendText: async () => ({ messageId: 'native-1' }),
    });
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('accepted');
    expect(probe.batches).toHaveLength(0);
  });

  it('does not gate group sends', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    const service = new SendIntentService({
      memoryStore: memory,
      verification: makeVerification(memory, probe),
      sendText: async () => ({ messageId: 'native-1' }),
    });
    const result = await service.sendText(input({ chatId: '120207000000000000@g.us' }));
    expect(result.intent.state).toBe('accepted');
    expect(probe.batches).toHaveLength(0);
  });

  it('verifies once for a multi-bubble batch and fails the batch head cleanly', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    const service = new SendIntentService({
      memoryStore: memory,
      verification: makeVerification(memory, probe),
      sendText: async () => ({ messageId: 'native-1' }),
    });
    const batch = await service.createTextBatch([
      input({ sourceKind: 'ui', sourceId: 'batch-493:part-1-of-2', text: 'One' }),
      input({ sourceKind: 'ui', sourceId: 'batch-493:part-2-of-2', text: 'Two' }),
    ]);
    const first = batch[0];
    if (!first) throw new Error('Expected batch head');
    const headResult = await service.dispatch(first.intent.id);
    expect(headResult.intent.state).toBe('failed');
    const second = batch[1];
    if (!second) throw new Error('Expected second bubble');
    const tailResult = await service.dispatch(second.intent.id);
    expect(tailResult.intent.state).toBe('failed');
    expect(probe.batches).toHaveLength(1);
  });
});

function makeOrchestrator(memory: MemoryStore, probe: FakeProbe, sent: string[]) {
  return new BroadcastOrchestrator({
    store: memory.getBroadcastStore(),
    memoryStore: memory,
    composer: new BroadcastComposer({ brandName: 'Fable' }),
    verification: makeVerification(memory, probe, () => Date.now()),
    whatsappClient: {
      getState: () => ({ state: 'connected', updatedAt: Date.now() }),
      sendMessage: async (chatId) => { sent.push(chatId); return { messageId: `wa-${sent.length}` }; },
      sendVoiceNote: async () => ({ messageId: 'wa-voice' }),
      sendRichMedia: async () => ({ messageId: 'wa-media' }),
    },
    defaultTransport: 'baileys',
    sleep: async () => {},
  });
}

describe('broadcast verification preflight (#493)', () => {
  it('creates not-on-WhatsApp recipients as skipped with the reason surfaced', async () => {
    const memory = makeStore();
    const now = Date.now();
    seedInbound(memory, ON, 'Ahmed', now - 1000);
    seedInbound(memory, OFF, 'Mona', now - 2000);
    const probe = new FakeProbe();
    probe.answers.set('201000000001', { exists: true });
    const sent: string[] = [];
    const orchestrator = makeOrchestrator(memory, probe, sent);
    // Force the OFF verdict past the inbound-history warm start: a stale
    // negative recorded after the inbound proves deregistration.
    memory.getWhatsAppVerificationStore().upsertResult({
      phoneDigits: '201000000002', chatId: OFF, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: now, expiresAt: now + 7 * DAY,
    });
    const created = await orchestrator.createCampaign({
      name: 'Promo', goal: 'Offer', approvalMode: 'preview_approve',
      richContent: { kind: 'text', messageGoal: 'Offer for {{name}}' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    const off = created.recipients.find((recipient) => recipient.chatId === OFF);
    expect(off?.status).toBe('skipped');
    expect(off?.error).toMatch(/not on WhatsApp/i);
    const on = created.recipients.find((recipient) => recipient.chatId === ON);
    expect(on?.status).toBe('draft');
    expect(created.campaign.stats.skipped).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('rechecks at dispatch and skips a recipient whose verdict flipped after approval', async () => {
    const memory = makeStore();
    const now = Date.now();
    seedInbound(memory, ON, 'Ahmed', now - 1000);
    const probe = new FakeProbe();
    probe.answers.set('201000000001', { exists: true });
    const sent: string[] = [];
    const orchestrator = makeOrchestrator(memory, probe, sent);
    const created = await orchestrator.createCampaign({
      name: 'Promo', goal: 'Offer', approvalMode: 'preview_approve',
      richContent: { kind: 'text', messageGoal: 'Offer' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    memory.getWhatsAppVerificationStore().upsertResult({
      phoneDigits: '201000000001', chatId: ON, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: Date.now(), expiresAt: Date.now() + 7 * DAY,
    });
    orchestrator.approveCampaign(created.campaign.id);
    await orchestrator.startDispatchInBackground(created.campaign.id);
    const recipient = memory.getBroadcastStore().listRecipients(created.campaign.id)[0];
    expect(recipient?.status).toBe('skipped');
    expect(recipient?.error).toMatch(/not on WhatsApp/i);
    expect(sent).toHaveLength(0);
  });

  it('sends when verification is unknown at dispatch (fail-safe)', async () => {
    const memory = makeStore();
    const now = Date.now();
    seedInbound(memory, ON, 'Ahmed', now - 1000);
    const probe = new FakeProbe();
    probe.failure = new Error('transport down');
    const sent: string[] = [];
    const orchestrator = makeOrchestrator(memory, probe, sent);
    const created = await orchestrator.createCampaign({
      name: 'Promo', goal: 'Offer', approvalMode: 'autonomous',
      richContent: { kind: 'text', messageGoal: 'Offer' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);
    expect(sent).toEqual([ON]);
  });
});

describe('contact import verification preflight (#493)', () => {
  it('imports everyone but reports and caches the not-on-WhatsApp rows', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    probe.answers.set('201000000001', { exists: true });
    const verification = makeVerification(memory, probe);
    const app = new Hono();
    registerCrmRoutes(app, {
      crmStore: memory.getCrmStore(),
      memoryStore: memory,
      idempotency: new IdempotencyReceiptStore(new Database(':memory:')),
      ownerScope: () => 'owner',
      verification,
    });
    const csv = 'name,phone\nAhmed,+201000000001\nMona,+201000000002\n';
    const response = await app.request('/api/crm/contacts/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ csv }),
    });
    expect(response.status).toBe(200);
    const body = await jsonRecord(response);
    expect(body.imported).toBe(2);
    const summary = body.verification;
    if (!isRecord(summary)) throw new Error('Expected verification summary');
    expect(summary.checked).toBe(2);
    expect(summary.onWhatsapp).toBe(1);
    expect(summary.notOnWhatsapp).toEqual([{ chatId: OFF, phone: '+201000000002' }]);
    expect(verification.peek(OFF)?.status).toBe('not_on_whatsapp');
    expect(memory.getDossier(OFF)).toBeDefined();
  });
});

function makeApp() {
  const memory = makeStore();
  const probe = new FakeProbe();
  probe.answers.set('201000000001', { exists: true });
  const verification = makeVerification(memory, probe);
  const app = new Hono();
  registerVerificationRoutes(app, { verification });
  return { app, probe, verification };
}

describe('verification operator API (#493)', () => {
  it('serves stats, contact verdicts, recheck, and bounded batch verify', async () => {
    const { app } = makeApp();
    const recheck = await app.request('/api/verification/recheck', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '+201000000001' }),
    });
    expect(recheck.status).toBe(200);
    const recheckBody = await jsonRecord(recheck);
    expect(recheckBody.supported).toBe(true);
    if (!isRecord(recheckBody.decision)) throw new Error('Expected decision');
    expect(recheckBody.decision.status).toBe('on_whatsapp');

    const stats = await jsonRecord(await app.request('/api/verification/stats'));
    expect(stats.supported).toBe(true);
    if (!isRecord(stats.store)) throw new Error('Expected store stats');
    expect(stats.store.onWhatsapp).toBe(1);

    const contact = await jsonRecord(await app.request(`/api/verification/contact?chatId=${encodeURIComponent(ON)}`));
    if (!isRecord(contact.record)) throw new Error('Expected record');
    expect(contact.record.status).toBe('on_whatsapp');
    expect(contact.record.fresh).toBe(true);

    const batch = await jsonRecord(await app.request('/api/verification/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phones: ['+201000000001', '+201000000002'] }),
    }));
    if (!Array.isArray(batch.results)) throw new Error('Expected results');
    expect(batch.results).toHaveLength(2);
  });

  it('rejects malformed operator requests', async () => {
    const { app } = makeApp();
    const bad = await app.request('/api/verification/recheck', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: 'not-a-number' }),
    });
    expect(bad.status).toBe(400);
    const oversized = await app.request('/api/verification/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phones: Array.from({ length: 101 }, () => '+201000000001') }),
    });
    expect(oversized.status).toBe(400);
  });
});

function mcpContext(memory: MemoryStore, verification: WhatsAppVerificationService): McpToolContext {
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memory);
  const sendIntents = new SendIntentService({
    memoryStore: memory,
    verification,
    sendText: async () => ({ messageId: 'mcp-test' }),
  });
  return {
    memoryStore: memory,
    moderatorAgent,
    whatsappClient: new WhatsAppSocketClient(),
    getDelivery: () => sendIntents,
  };
}

describe('verification MCP tools (#493)', () => {
  it('exposes stats, contact, recheck, and list tools with honest results', async () => {
    const memory = makeStore();
    const probe = new FakeProbe();
    probe.answers.set('201000000001', { exists: true });
    const verification = makeVerification(memory, probe);
    const ctx = mcpContext(memory, verification);
    const byName = new Map(verificationTools.map((tool) => [tool.name, tool]));
    expect([...byName.keys()].toSorted()).toEqual([
      'whatsapp_get_contact_verification',
      'whatsapp_get_verification_stats',
      'whatsapp_list_verification_records',
      'whatsapp_recheck_whatsapp_number',
    ]);
    const recheck = byName.get('whatsapp_recheck_whatsapp_number');
    if (!recheck) throw new Error('Expected recheck tool');
    const rechecked = await recheck.handler({ phone: '+201000000001' }, ctx);
    if (!isRecord(rechecked) || !isRecord(rechecked.decision)) throw new Error('Expected decision');
    expect(rechecked.decision.status).toBe('on_whatsapp');
    const statsTool = byName.get('whatsapp_get_verification_stats');
    if (!statsTool) throw new Error('Expected stats tool');
    const stats = await statsTool.handler({}, ctx);
    if (!isRecord(stats) || !isRecord(stats.store)) throw new Error('Expected stats');
    expect(stats.store.onWhatsapp).toBe(1);
    const listTool = byName.get('whatsapp_list_verification_records');
    if (!listTool) throw new Error('Expected list tool');
    const listed = await listTool.handler({ status: 'on_whatsapp' }, ctx);
    if (!isRecord(listed)) throw new Error('Expected list result');
    expect(listed.total).toBe(1);
  });
});
