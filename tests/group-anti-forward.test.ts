import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_GROUP_ANTI_FORWARD_CONFIG,
  evaluateAntiForward,
  extractForwardedNewsletterProvenance,
  isGroupAntiForwardConfig,
  salesSignals,
  type GroupAntiForwardConfig,
} from '../src/domain/group-anti-forward';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import { Database } from 'bun:sqlite';
import { GroupAntiForwardStore, createGroupAntiForwardTable } from '../src/domain/group-anti-forward-store';

// #961: group anti-forward guard, flag-only v1. Forwarded-newsletter
// provenance is detected by a bounded-depth walk; sales-guard mode needs a
// signal combination, never one keyword; exemptions and dedup keep the
// owner notice list honest. Nothing is deleted, muted, or sent.

const GROUP = '120363000000000001@g.us';
const SENDER = '201000000002@s.whatsapp.net';
const CHANNEL = '120363000000000099@newsletter';
const PROVENANCE = { newsletterJid: CHANNEL, newsletterName: 'Promo Channel', serverMessageId: 42 };

function config(partial: Partial<GroupAntiForwardConfig> = {}): GroupAntiForwardConfig {
  return {
    enabled: true,
    groups: [{ groupId: GROUP, mode: 'flag', exemptSenders: [], exemptChannels: [] }],
    ...partial,
  };
}

function evaluate(partial: Partial<Parameters<typeof evaluateAntiForward>[0]> = {}) {
  return evaluateAntiForward({
    config: config(),
    chatId: GROUP,
    sender: SENDER,
    isFromMe: false,
    provenance: PROVENANCE,
    text: 'hello group',
    ...partial,
  });
}

import { Hono } from 'hono';
import { createInboundMessageHandler } from '../src/agent/inbound-message-handler';
import { GroupChimeInGate } from '../src/agent/group-chime-in-gate';
import { registerGroupAntiForwardRoutes } from '../src/server/group-anti-forward-routes';
import { SSEBroadcaster } from '../src/server/sse';
import { groupTools } from '../src/mcp/tools/groups';
import type { ChatMessage } from '../src/domain/types';
import { BaileysInboundParser, type BaileysInboundParserHost } from '../src/transport/baileys-inbound-parser';
import { DEFAULT_MODERATOR_PERSONA } from '../src/ai/moderator-agent-support';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import type { WAMessage } from '@whiskeysockets/baileys';

describe('forwarded-newsletter provenance walk (#961)', () => {
  it('finds provenance on the message contextInfo', () => {
    const raw = { extendedTextMessage: { text: 'hi', contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } } };
    expect(extractForwardedNewsletterProvenance(raw)).toEqual(PROVENANCE);
  });

  it('finds provenance nested under ephemeral/view-once wrappers', () => {
    const raw = {
      ephemeralMessage: { message: { viewOnceMessageV2: { message: {
        imageMessage: { caption: 'x', contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } },
      } } } },
    };
    expect(extractForwardedNewsletterProvenance(raw)).toEqual(PROVENANCE);
  });

  it('never attributes a quoted forwarded post to the quoting message', () => {
    const raw = { extendedTextMessage: { text: 'look at this', contextInfo: {
      stanzaId: 'q1',
      quotedMessage: { extendedTextMessage: { text: 'promo', contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } } },
    } } };
    expect(extractForwardedNewsletterProvenance(raw)).toBeUndefined();
  });

  it('absent field is no signal, never guessed from ordinary forwards', () => {
    expect(extractForwardedNewsletterProvenance({ extendedTextMessage: { text: 'hi', contextInfo: { isForwarded: true, forwardingScore: 9 } } })).toBeUndefined();
    expect(extractForwardedNewsletterProvenance(undefined)).toBeUndefined();
    expect(extractForwardedNewsletterProvenance(null)).toBeUndefined();
    expect(extractForwardedNewsletterProvenance('forwardedNewsletterMessageInfo')).toBeUndefined();
  });

  it('bounds depth, node count, and cycles', () => {
    let deep: Record<string, unknown> = { contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } };
    for (let i = 0; i < 40; i += 1) deep = { wrap: deep };
    expect(extractForwardedNewsletterProvenance(deep)).toBeUndefined();

    const cyclicInner: Record<string, unknown> = {};
    const cyclic: Record<string, unknown> = { a: cyclicInner };
    cyclicInner.self = cyclic;
    expect(extractForwardedNewsletterProvenance(cyclic)).toBeUndefined();

    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i += 1) wide[`k${i}`] = { nested: { deep: i } };
    wide.zzz = { contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } };
    expect(extractForwardedNewsletterProvenance(wide)).toBeUndefined();
  });

  it('validates and bounds the provenance fields', () => {
    const raw = { contextInfo: { forwardedNewsletterMessageInfo: {
      newsletterJid: 'x'.repeat(200), newsletterName: `  ${'n'.repeat(300)}  `, serverMessageId: -3,
    } } };
    const found = extractForwardedNewsletterProvenance(raw);
    expect(found?.newsletterJid).toBeUndefined();
    expect(found?.newsletterName?.length).toBeLessThanOrEqual(120);
    expect(found?.serverMessageId).toBeUndefined();
    // An empty info object still proves provenance; fields are best-effort.
    expect(extractForwardedNewsletterProvenance({ contextInfo: { forwardedNewsletterMessageInfo: {} } })).toEqual({});
  });
});

describe('sales signal combination (#961)', () => {
  it('a forwarded news post without sales signals does not flag in sales-guard mode', () => {
    const cfg = config({ groups: [{ groupId: GROUP, mode: 'sales-guard', exemptSenders: [], exemptChannels: [] }] });
    expect(evaluate({ config: cfg, text: 'Breaking: the city council approved the new metro line today.' }).action).toBe('none');
  });

  it('one keyword alone never flags', () => {
    expect(salesSignals('discount').length).toBeLessThan(2);
    const cfg = config({ groups: [{ groupId: GROUP, mode: 'sales-guard', exemptSenders: [], exemptChannels: [] }] });
    expect(evaluate({ config: cfg, text: 'Big discount today on everything in the store, come visit us this week.' }).action).toBe('none');
    expect(evaluate({ config: cfg, text: 'The price of bread rose again this month, officials said.' }).action).toBe('none');
  });

  it('price plus call-to-action flags', () => {
    const cfg = config({ groups: [{ groupId: GROUP, mode: 'sales-guard', exemptSenders: [], exemptChannels: [] }] });
    const verdict = evaluate({ config: cfg, text: 'Only 499 EGP! Order now and get yours today.' });
    expect(verdict.action).toBe('flag');
    expect(verdict.signals).toContain('price');
    expect(verdict.signals).toContain('cta');
  });

  it('Arabic price plus CTA flags; Arabic news does not', () => {
    const cfg = config({ groups: [{ groupId: GROUP, mode: 'sales-guard', exemptSenders: [], exemptChannels: [] }] });
    expect(evaluate({ config: cfg, text: 'السعر ٢٥٠ جنيه بس، اطلب دلوقتي قبل ما يخلص' }).action).toBe('flag');
    expect(evaluate({ config: cfg, text: 'أعلنت الحكومة اليوم عن خطة جديدة لتطوير الطرق في المحافظة' }).action).toBe('none');
  });

  it('urgency plus discount without price or CTA does not flag', () => {
    const cfg = config({ groups: [{ groupId: GROUP, mode: 'sales-guard', exemptSenders: [], exemptChannels: [] }] });
    expect(evaluate({ config: cfg, text: 'Hurry, limited time discount, last chance!' }).action).toBe('none');
  });

  it('scans long adversarial input in bounded time', () => {
    const hostile = `${'order now '.repeat(20_000)}${'9'.repeat(100_000)} EGP ${'a'.repeat(100_000)}`;
    const started = performance.now();
    const signals = salesSignals(hostile);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(signals).toContain('cta');
  });
});

describe('anti-forward evaluation (#961)', () => {
  it('flag mode flags a forwarded-newsletter post in an opted-in group', () => {
    const verdict = evaluate();
    expect(verdict.action).toBe('flag');
    expect(verdict.reason).toBe('forwarded_newsletter');
    expect(verdict.mode).toBe('flag');
  });

  it('flag off or group not opted in is today exactly', () => {
    expect(evaluate({ config: { ...config(), enabled: false } })).toMatchObject({ action: 'none', reason: 'disabled' });
    expect(evaluate({ chatId: '120363000000000777@g.us' })).toMatchObject({ action: 'none', reason: 'group_not_opted_in' });
    expect(evaluate({ config: DEFAULT_GROUP_ANTI_FORWARD_CONFIG }).action).toBe('none');
  });

  it('ordinary forwards and missing provenance never flag', () => {
    expect(evaluate({ provenance: undefined })).toMatchObject({ action: 'none', reason: 'no_provenance' });
  });

  it('owner and exempt senders/channels never flag', () => {
    expect(evaluate({ isFromMe: true })).toMatchObject({ action: 'none', reason: 'owner' });
    const senderExempt = config({ groups: [{ groupId: GROUP, mode: 'flag', exemptSenders: ['201000000002'], exemptChannels: [] }] });
    expect(evaluate({ config: senderExempt })).toMatchObject({ action: 'none', reason: 'exempt_sender' });
    const channelExempt = config({ groups: [{ groupId: GROUP, mode: 'flag', exemptSenders: [], exemptChannels: [CHANNEL] }] });
    expect(evaluate({ config: channelExempt })).toMatchObject({ action: 'none', reason: 'exempt_channel' });
  });

  it('non-group chats never flag', () => {
    expect(evaluate({ chatId: SENDER })).toMatchObject({ action: 'none', reason: 'not_group' });
  });
});

describe('anti-forward config validation (#961)', () => {
  it('accepts the default and a full config through the persona patch boundary', () => {
    expect(isGroupAntiForwardConfig(DEFAULT_GROUP_ANTI_FORWARD_CONFIG)).toBe(true);
    expect(DEFAULT_GROUP_ANTI_FORWARD_CONFIG.enabled).toBe(false);
    expect(isPersonaPatch({ groupAntiForward: config() })).toBe(true);
  });

  it('rejects malformed configs fail-closed', () => {
    expect(isPersonaPatch({ groupAntiForward: { enabled: true, groups: [{ groupId: 'not-a-group', mode: 'flag', exemptSenders: [], exemptChannels: [] }] } })).toBe(false);
    expect(isPersonaPatch({ groupAntiForward: { enabled: true, groups: [{ groupId: GROUP, mode: 'delete', exemptSenders: [], exemptChannels: [] }] } })).toBe(false);
    expect(isPersonaPatch({ groupAntiForward: { enabled: 'yes', groups: [] } })).toBe(false);
    expect(isPersonaPatch({ groupAntiForward: { enabled: true, groups: [], extra: 1 } })).toBe(false);
    const dup = { groupId: GROUP, mode: 'flag', exemptSenders: [], exemptChannels: [] };
    expect(isPersonaPatch({ groupAntiForward: { enabled: true, groups: [dup, dup] } })).toBe(false);
  });
});

describe('anti-forward flag store (#961)', () => {
  it('creates exactly one deduped flag per message and resolves it', () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    const flags = store.getGroupAntiForwardStore();
    const input = {
      chatId: GROUP, messageId: 'm1', sender: SENDER, mode: 'flag' as const,
      reason: 'forwarded_newsletter' as const, signals: [] as const,
      provenance: PROVENANCE, now: 1_700_000_000_000,
    };
    const first = flags.createFlag(input);
    expect(first.created).toBe(true);
    const replay = flags.createFlag(input);
    expect(replay.created).toBe(false);
    expect(replay.flag.id).toBe(first.flag.id);

    expect(flags.listFlags({ status: 'open' })).toHaveLength(1);
    const resolved = flags.resolveFlag(first.flag.id, { resolution: 'dismissed', resolvedBy: 'owner', now: 1_700_000_100_000 });
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolution).toBe('dismissed');
    expect(flags.listFlags({ status: 'open' })).toHaveLength(0);
    // Resolving twice is idempotent and keeps the first verdict.
    const again = flags.resolveFlag(first.flag.id, { resolution: 'exempted_sender', resolvedBy: 'owner' });
    expect(again?.resolution).toBe('dismissed');
    expect(flags.resolveFlag('missing-id', { resolution: 'dismissed', resolvedBy: 'owner' })).toBeUndefined();
  });

  it('stores metadata only: no message text column exists on the flag', () => {
    const store = new MemoryStore({ dbPath: ':memory:' });
    const { flag } = store.getGroupAntiForwardStore().createFlag({
      chatId: GROUP, messageId: 'm2', sender: SENDER, mode: 'sales-guard',
      reason: 'sales_signals', signals: ['price', 'cta'], provenance: PROVENANCE,
    });
    expect(Object.keys(flag)).not.toContain('text');
    expect(flag.signals).toEqual(['price', 'cta']);
    expect(flag.newsletterJid).toBe(CHANNEL);
  });

  it('refuses a flag row whose stored signals are damaged instead of showing no signals', () => {
    const db = new Database(':memory:');
    createGroupAntiForwardTable(db);
    const flags = new GroupAntiForwardStore(db);
    const { flag } = flags.createFlag({
      chatId: GROUP, messageId: 'm3', sender: SENDER, mode: 'sales-guard',
      reason: 'sales_signals', signals: ['price'], provenance: PROVENANCE,
    });
    db.query('UPDATE group_anti_forward_flags SET signals_json = ? WHERE id = ?').run('{"price":true}', flag.id);
    expect(() => flags.getFlag(flag.id)).toThrow(/signals_json/);
    db.query('UPDATE group_anti_forward_flags SET signals_json = ? WHERE id = ?').run('["price","lottery"]', flag.id);
    expect(() => flags.getFlag(flag.id)).toThrow(/signal/);
    db.close();
  });
});


function setupInbound(cfg: GroupAntiForwardConfig) {
  const memoryStore = new MemoryStore({ dbPath: ':memory:' });
  const broadcasts: string[] = [];
  const sse = new SSEBroadcaster();
  const original = sse.broadcast.bind(sse);
  sse.broadcast = (event, data) => { broadcasts.push(event); original(event, data); };
  const pushed: ChatMessage[] = [];
  const handler = createInboundMessageHandler({
    transportMode: 'baileys',
    brandId: undefined,
    sse,
    memoryStore,
    emitCatalog: () => {},
    recipientDirectory: undefined,
    moderatorAgent: {
      isPersonaConfigured: () => true,
      getPersona: () => ({ ...DEFAULT_MODERATOR_PERSONA, groupAntiForward: cfg }),
    },
    deferredServices: {},
    newContactChats: new Set<string>(),
    burstAccumulator: { push: (msg) => { pushed.push(msg); return true; } },
    shadowIngress: undefined,
    groupGate: new GroupChimeInGate(),
    transportHealth: memoryStore.getTransportHealthStore(),
    correctionSideEffects: () => {},
    proactiveScheduler: undefined,
    whatsappClient: undefined,
    inboundOwner: 'test-owner',
    recordAttribution: () => {},
    chatwootBridge: {
      stageInboundLocation: () => true, stageInboundMedia: () => true,
      stageInboundContactCards: () => true, stageLiveLocationUpdate: () => true,
    },
  });
  return { handler, memoryStore, broadcasts, pushed };
}

function forwardedMessage(id: string): ChatMessage {
  return {
    id, chatId: GROUP, sender: SENDER, text: 'promo blast', timestamp: 1_700_000_000_000,
    isFromMe: false, type: 'text', forwardedNewsletter: PROVENANCE,
  };
}

describe('anti-forward inbound wiring (#961)', () => {

  it('flags a live forwarded post exactly once; replay and history never re-flag', async () => {
    const { handler, memoryStore, broadcasts } = setupInbound(config());
    await handler(forwardedMessage('f1'), { historical: false });
    await handler(forwardedMessage('f1'), { historical: false });
    await handler(forwardedMessage('f2'), { historical: true });
    const flags = memoryStore.getGroupAntiForwardStore().listFlags({ status: 'open' });
    expect(flags).toHaveLength(1);
    expect(flags[0]?.messageId).toBe('f1');
    expect(broadcasts.filter((event) => event === 'group_anti_forward_flag')).toHaveLength(1);
    // The message itself is untouched and still stored for the owner.
    expect(memoryStore.getMessage(GROUP, 'f1')?.text).toBe('promo blast');
  });

  it('flag off creates no flag and changes nothing else', async () => {
    const { handler, memoryStore } = setupInbound({ enabled: false, groups: config().groups });
    await handler(forwardedMessage('f3'), { historical: false });
    expect(memoryStore.getGroupAntiForwardStore().listFlags()).toHaveLength(0);
    expect(memoryStore.getMessage(GROUP, 'f3')).toBeDefined();
  });
});

describe('anti-forward API + MCP surfaces (#961)', () => {
  it('lists and resolves flags over HTTP with validation', async () => {
    const memoryStore = new MemoryStore({ dbPath: ':memory:' });
    const { flag } = memoryStore.getGroupAntiForwardStore().createFlag({
      chatId: GROUP, messageId: 'api1', sender: SENDER, mode: 'flag',
      reason: 'forwarded_newsletter', signals: [], provenance: PROVENANCE,
    });
    const app = new Hono();
    registerGroupAntiForwardRoutes(app, { memoryStore, sse: new SSEBroadcaster() });

    const listed = await app.request('/api/groups/anti-forward/flags?status=open');
    expect(listed.status).toBe(200);
    const body: unknown = await listed.json();
    if (!isRecord(body) || !Array.isArray(body.flags) || !isRecord(body.flags[0])) {
      throw new Error('expected flags payload');
    }
    expect(body.openCount).toBe(1);
    expect(body.flags[0].id).toBe(flag.id);

    const badStatus = await app.request('/api/groups/anti-forward/flags?status=nope');
    expect(badStatus.status).toBe(400);

    const badResolve = await app.request(`/api/groups/anti-forward/flags/${flag.id}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'delete_message' }),
    });
    expect(badResolve.status).toBe(400);

    const resolved = await app.request(`/api/groups/anti-forward/flags/${flag.id}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'dismissed' }),
    });
    expect(resolved.status).toBe(200);
    expect(memoryStore.getGroupAntiForwardStore().countOpen()).toBe(0);

    const missing = await app.request('/api/groups/anti-forward/flags/nope/resolve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'dismissed' }),
    });
    expect(missing.status).toBe(404);
  });

  it('exposes list/resolve MCP tools over the same store', async () => {
    const memoryStore = new MemoryStore({ dbPath: ':memory:' });
    const { flag } = memoryStore.getGroupAntiForwardStore().createFlag({
      chatId: GROUP, messageId: 'mcp1', sender: SENDER, mode: 'sales-guard',
      reason: 'sales_signals', signals: ['price', 'cta'], provenance: PROVENANCE,
    });
    const list = groupTools.find((tool) => tool.name === 'whatsapp_group_anti_forward_flags');
    const resolve = groupTools.find((tool) => tool.name === 'whatsapp_group_anti_forward_flag_resolve');
    expect(list?.readOnly).toBe(true);
    if (!list || !resolve) throw new Error('missing anti-forward tools');
    const ctx: McpToolContext = {
      memoryStore,
      moderatorAgent: new ModeratorAgent(
        llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore,
      ),
      whatsappClient: new WhatsAppSocketClient(),
      getDelivery: () => new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'mcp-test' }) }),
    };
    const listed = await list.handler({ status: 'open' }, ctx);
    if (!isRecord(listed)) throw new Error('expected flags payload');
    expect(listed.openCount).toBe(1);
    const resolved = await resolve.handler({ flagId: flag.id, resolution: 'exempted_channel' }, ctx);
    if (!isRecord(resolved) || !isRecord(resolved.flag)) throw new Error('expected resolved flag');
    expect(resolved.flag.status).toBe('resolved');
    expect(resolved.flag.resolution).toBe('exempted_channel');
  });
});


describe('anti-forward Baileys parser provenance (#961)', () => {
  const host: BaileysInboundParserHost = {
    sock: null,
    mediaDownloader: async () => { throw new Error('no media'); },
    canonicalizeJid: async (jid: string) => jid,
    handleUpsertCorrection: async () => false,
    handlePollUpdateMessage: async () => {},
    unwrapMessage: (msg) => {
      if (!msg) return null;
      const inner = msg.ephemeralMessage?.message ?? msg.viewOnceMessage?.message ??
        msg.viewOnceMessageV2?.message ?? msg.documentWithCaptionMessage?.message;
      return inner ? host.unwrapMessage(inner) : msg;
    },
  };

  it('attaches provenance from contextInfo and leaves ordinary messages clean', async () => {
    const parser = new BaileysInboundParser(host);
    const raw: WAMessage = {
      key: { remoteJid: GROUP, participant: SENDER, id: 'p1', fromMe: false },
      messageTimestamp: 1_700_000_000,
      pushName: 'Sender',
      message: { extendedTextMessage: { text: 'promo', contextInfo: { forwardedNewsletterMessageInfo: PROVENANCE } } },
    };
    const outcome = await parser.parse(raw);
    expect(outcome.message?.forwardedNewsletter).toEqual(PROVENANCE);

    const ordinary: WAMessage = {
      ...raw,
      key: { ...raw.key, id: 'p2' },
      message: { extendedTextMessage: { text: 'hi all', contextInfo: { isForwarded: true, forwardingScore: 3 } } },
    };
    const clean = await parser.parse(ordinary);
    expect(clean.message?.forwardedNewsletter).toBeUndefined();
  });
});
