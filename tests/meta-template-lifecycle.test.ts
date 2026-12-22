import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { BroadcastComposer } from '../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../src/agent/broadcast-orchestrator';
import {
  normalizeMetaTemplateStatus,
  templateSendBlockReason,
  type MetaTemplateStore,
} from '../src/domain/meta-template-lifecycle';
import { MemoryStore } from '../src/domain/memory-store';
import { resolveTemplateBodyParameters } from '../src/domain/template-variables';
import { runDoctor } from '../src/doctor';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { broadcastTools } from '../src/mcp/tools/broadcasts';
import { registerBroadcastRoutes } from '../src/server/broadcast-routes';
import { MetaCloudApi, type MetaCloudWebhookEvent } from '../src/transport/meta-cloud-api';
import { isRecord } from '../src/mcp/records';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const NOW = 1_700_000_000_000;
const AHMED = '201001112233@s.whatsapp.net';
const SARA = '201007778899@s.whatsapp.net';
const WABA = '9988776655';

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error instanceof Error ? error.message : '').toMatch(pattern);
}

function seedConnectedChat(store: MemoryStore, chatId: string, name: string, lastInboundAtMs: number) {
  store.saveChat({
    id: chatId, name, phoneNumber: chatId.replace(/@.*/, ''), unreadCount: 0,
    lastMessage: 'Interested in pricing', lastTimestamp: lastInboundAtMs,
    isGroup: false, agentMode: 'autopilot',
  });
  store.addMessage({
    id: `msg-${chatId}-1`, chatId, sender: chatId, senderName: name,
    text: 'Interested in pricing', timestamp: lastInboundAtMs, isFromMe: false, type: 'text',
  });
}

function providerTemplate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tpl-1', name: 'order_update', language: 'en_US', status: 'APPROVED',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: 'Hi {{1}}, order {{2}} total {{3}} EGP' }],
    ...overrides,
  };
}

interface Harness {
  memoryStore: MemoryStore;
  templateStore: MetaTemplateStore;
  bodies: Array<Record<string, unknown>>;
  listCalls: string[];
  orchestrator: BroadcastOrchestrator;
  setPages: (pages: Array<Record<string, unknown>>) => void;
  setListFailure: (status: number | null) => void;
}

function harness(): Harness {
  const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
  const broadcastStore = memoryStore.getBroadcastStore();
  const templateStore = memoryStore.getMetaTemplateStore();
  seedConnectedChat(memoryStore, AHMED, 'Ahmed Ali', NOW - 48 * 60 * 60 * 1000);
  seedConnectedChat(memoryStore, SARA, 'Sara Hassan', NOW - 48 * 60 * 60 * 1000);
  const bodies: Array<Record<string, unknown>> = [];
  const listCalls: string[] = [];
  let pages: Array<Record<string, unknown>> = [{ data: [providerTemplate()] }];
  let listFailure: number | null = null;
  const metaClient = new MetaCloudApi({
    config: {
      graphVersion: 'v21.0', phoneNumberId: '123456789', businessAccountId: WABA,
      accessToken: ['meta', 'token', 'test'].join('-'),
      appSecret: ['app', 'secret', 'test'].join('-'),
      webhookVerifyToken: 'verify-token',
    },
    now: () => NOW,
    fetch: async (url, init) => {
      const href = typeof url === 'string' ? url : url instanceof Request ? url.url : url.href;
      if (href.includes('/message_templates')) {
        listCalls.push(href);
        if (listFailure !== null) return new Response('provider error body must not echo', { status: listFailure });
        const after = new URL(href).searchParams.get('after');
        const index = after ? Number(after) : 0;
        const page = pages[index] ?? { data: [] };
        const hasNext = index + 1 < pages.length;
        return Response.json({
          ...page,
          ...(hasNext ? { paging: { cursors: { after: String(index + 1) }, next: 'https://evil.example/steal' } } : {}),
        });
      }
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON transport payload');
      const body: unknown = JSON.parse(init.body);
      if (!isRecord(body)) throw new Error('Expected a transport payload object');
      bodies.push(body);
      return new Response(JSON.stringify({ messages: [{ id: `wamid.test_${bodies.length}` }] }), { status: 200 });
    },
  });
  const orchestrator = new BroadcastOrchestrator({
    store: broadcastStore, memoryStore, composer: new BroadcastComposer(),
    metaClient, templateStore, defaultTransport: 'meta-cloud',
    now: () => NOW, sleep: async () => {},
  });
  return {
    memoryStore, templateStore, bodies, listCalls, orchestrator,
    setPages: (next) => { pages = next; },
    setListFailure: (status) => { listFailure = status; },
  };
}

const orderContent = {
  kind: 'template' as const,
  messageGoal: 'Order update',
  templateName: 'order_update',
  templateLanguage: 'en_US',
  templateVariables: [
    { source: 'contact' as const, field: 'first_name' as const },
    { source: 'explicit' as const, name: 'order_id' },
    { source: 'explicit' as const, name: 'amount' },
  ],
};

function templateComponents(bodies: Array<Record<string, unknown>>, to: string): Array<Record<string, unknown>> {
  const payload = bodies.find((body) => body.to === to);
  if (!payload || !isRecord(payload.template)) {
    throw new Error(`Expected a template payload for ${to}`);
  }
  // The transport omits the components key entirely when there are none.
  return Array.isArray(payload.template.components) ? payload.template.components.filter(isRecord) : [];
}

describe('#417 slice 2: Meta template status normalization', () => {
  test('maps provider statuses onto the stable internal lifecycle', () => {
    expect(normalizeMetaTemplateStatus('APPROVED')).toBe('approved');
    expect(normalizeMetaTemplateStatus('PENDING')).toBe('pending');
    expect(normalizeMetaTemplateStatus('PENDING_REVIEW')).toBe('pending');
    expect(normalizeMetaTemplateStatus('IN_APPEAL')).toBe('pending');
    expect(normalizeMetaTemplateStatus('REJECTED')).toBe('rejected');
    expect(normalizeMetaTemplateStatus('PAUSED')).toBe('paused');
    expect(normalizeMetaTemplateStatus('LIMIT_EXCEEDED')).toBe('paused');
    expect(normalizeMetaTemplateStatus('DISABLED')).toBe('disabled');
    expect(normalizeMetaTemplateStatus('PENDING_DELETION')).toBe('disabled');
    expect(normalizeMetaTemplateStatus('DELETED')).toBe('disabled');
    expect(normalizeMetaTemplateStatus('SOMETHING_NEW')).toBe('unknown');
    expect(normalizeMetaTemplateStatus(undefined)).toBe('unknown');
    expect(normalizeMetaTemplateStatus(' approved ')).toBe('approved');
  });

  test('send gating: legacy never-synced templates stay sendable, synced non-approved block with reasons', () => {
    expect(templateSendBlockReason(undefined, undefined, 'order_update')).toBeNull();
    const synced = { lastSyncAt: NOW, lastSyncComplete: true, templateCount: 1 };
    expect(templateSendBlockReason(undefined, synced, 'order_update')).toMatch(/not found/i);
    const paused = {
      name: 'order_update', language: 'en_US', status: 'paused' as const,
      providerStatus: 'PAUSED', lastSyncedAt: NOW,
    };
    expect(templateSendBlockReason(paused, synced, 'order_update')).toMatch(/paused/i);
    expect(templateSendBlockReason({ ...paused, status: 'approved' as const, providerStatus: 'APPROVED' }, synced, 'order_update')).toBeNull();
    expect(templateSendBlockReason({ ...paused, status: 'unknown' as const, providerStatus: 'WEIRD' }, synced, 'order_update')).toMatch(/WEIRD|unknown/i);
    expect(templateSendBlockReason({ ...paused, status: 'approved' as const, missingSince: NOW }, synced, 'order_update')).toMatch(/no longer|not returned/i);
  });
});

describe('#417 slice 2: template sync', () => {
  test('syncs across pages by cursor (never the paging.next URL) and stores lifecycle metadata', async () => {
    const h = harness();
    h.setPages([
      { data: [providerTemplate()] },
      { data: [providerTemplate({ id: 'tpl-2', name: 'promo', status: 'PENDING_REVIEW', components: [{ type: 'BODY', text: 'Sale!' }] })] },
    ]);
    const result = await h.orchestrator.syncMetaTemplates();
    expect(result).toMatchObject({ synced: 2, complete: true });
    expect(h.listCalls).toHaveLength(2);
    expect(h.listCalls[0]).toContain(`/${WABA}/message_templates`);
    expect(h.listCalls[1]).toContain('after=1');
    expect(h.listCalls.join(' ')).not.toContain('evil.example');
    const order = h.templateStore.getTemplate('order_update', 'en_US');
    expect(order).toMatchObject({ status: 'approved', providerId: 'tpl-1', category: 'UTILITY', bodyVariableCount: 3, lastSyncedAt: NOW });
    expect(h.templateStore.getTemplate('promo', 'en_US')?.status).toBe('pending');
    expect(h.templateStore.getSyncState()).toMatchObject({ lastSyncAt: NOW, lastSyncComplete: true, templateCount: 2 });
    h.memoryStore.close();
  });

  test('a failed page leaves local templates untouched and records the failure', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    h.setPages([{ data: [providerTemplate()] }, { data: [] }]);
    h.setListFailure(500);
    await expectRejects(h.orchestrator.syncMetaTemplates(), /HTTP 500/);
    expect(h.templateStore.getTemplate('order_update', 'en_US')).toMatchObject({ status: 'approved', lastSyncedAt: NOW });
    const state = h.templateStore.getSyncState();
    expect(state?.lastSyncAt).toBe(NOW);
    expect(state?.lastError).toMatch(/HTTP 500/);
    expect(state?.lastError).not.toContain('provider error body');
    h.memoryStore.close();
  });

  test('complete sync marks vanished templates missing; partial sync does not', async () => {
    const h = harness();
    h.setPages([
      { data: [providerTemplate()] },
      { data: [providerTemplate({ id: 'tpl-2', name: 'promo', components: [{ type: 'BODY', text: 'Sale!' }] })] },
    ]);
    await h.orchestrator.syncMetaTemplates();
    // Partial: page cap reached before the second page.
    h.setPages([
      { data: [providerTemplate({ status: 'PAUSED' })] },
      { data: [providerTemplate({ id: 'tpl-2', name: 'promo', components: [{ type: 'BODY', text: 'Sale!' }] })] },
    ]);
    const partial = await h.orchestrator.syncMetaTemplates({ maxPages: 1 });
    expect(partial.complete).toBe(false);
    expect(h.templateStore.getTemplate('promo', 'en_US')?.missingSince).toBeUndefined();
    // Complete sync without promo: it is now missing and blocked.
    h.setPages([{ data: [providerTemplate({ status: 'PAUSED' })] }]);
    await h.orchestrator.syncMetaTemplates();
    const promo = h.templateStore.getTemplate('promo', 'en_US');
    expect(promo?.missingSince).toBe(NOW);
    expect(h.templateStore.getTemplate('order_update', 'en_US')?.status).toBe('paused');
    h.memoryStore.close();
  });

  test('webhook status updates transition the stored lifecycle', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    const updated = h.templateStore.applyStatusUpdate({
      name: 'order_update', language: 'en_US', providerStatus: 'REJECTED', providerId: 'tpl-1', reason: 'ABUSIVE_CONTENT',
    }, NOW + 1000);
    expect(updated.status).toBe('rejected');
    expect(updated.rejectedReason).toBe('ABUSIVE_CONTENT');
    const back = h.templateStore.applyStatusUpdate({
      name: 'order_update', language: 'en_US', providerStatus: 'APPROVED', providerId: 'tpl-1',
    }, NOW + 2000);
    expect(back.status).toBe('approved');
    expect(back.rejectedReason).toBeUndefined();
    h.memoryStore.close();
  });
});

describe('#417 slice 2: send gating and synced-body preflight', () => {
  test('campaign creation fails fast for a paused template and persists nothing', async () => {
    const h = harness();
    h.setPages([{ data: [providerTemplate({ status: 'PAUSED' })] }]);
    await h.orchestrator.syncMetaTemplates();
    await expectRejects(h.orchestrator.createCampaign({
      name: 'Orders', goal: 'Order update', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: orderContent,
      templateVariableValuesByChatId: { [AHMED]: { order_id: 'A-1', amount: '9' } },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /paused/i);
    expect(h.memoryStore.getBroadcastStore().listCampaigns()).toHaveLength(0);
    expect(h.bodies).toHaveLength(0);
    h.memoryStore.close();
  });

  test('campaign creation fails for a template missing from the synced list', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    await expectRejects(h.orchestrator.createCampaign({
      name: 'Ghost', goal: 'Ghost', transport: 'meta-cloud',
      richContent: { ...orderContent, templateName: 'ghost_template' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /not found|sync/i);
    expect(h.memoryStore.getBroadcastStore().listCampaigns()).toHaveLength(0);
    h.memoryStore.close();
  });

  test('dispatch pauses with zero sends when the template is paused after creation', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    const created = await h.orchestrator.createCampaign({
      name: 'Orders', goal: 'Order update', transport: 'meta-cloud', approvalMode: 'preview_approve',
      richContent: orderContent,
      templateVariableValuesByChatId: {
        [AHMED]: { order_id: 'A-1', amount: '9' }, [SARA]: { order_id: 'S-2', amount: '7' },
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    h.templateStore.applyStatusUpdate({ name: 'order_update', language: 'en_US', providerStatus: 'PAUSED' }, NOW + 500);
    h.orchestrator.approveCampaign(created.campaign.id);
    await h.orchestrator.startDispatchInBackground(created.campaign.id);
    expect(h.bodies).toHaveLength(0);
    expect(h.memoryStore.getBroadcastStore().getCampaign(created.campaign.id)?.status).toBe('paused');
    expect(h.memoryStore.getBroadcastStore().listRecipients(created.campaign.id).every((r) => r.status === 'approved')).toBe(true);
    h.memoryStore.close();
  });

  test('synced body drives count validation when the campaign carries no templateBody', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    await expectRejects(h.orchestrator.createCampaign({
      name: 'Short', goal: 'Order update', transport: 'meta-cloud',
      richContent: { ...orderContent, templateVariables: orderContent.templateVariables.slice(0, 2) },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /\{\{3\}\}/);
    h.memoryStore.close();
  });

  test('legacy sends use the synced body: zero variables send no body component, multi-variable legacy fails named', async () => {
    const h = harness();
    h.setPages([{ data: [
      providerTemplate({ id: 'tpl-9', name: 'plain_notice', components: [{ type: 'BODY', text: 'Your receipt is ready.' }] }),
      providerTemplate(),
    ] }]);
    await h.orchestrator.syncMetaTemplates();
    const plain = await h.orchestrator.createCampaign({
      name: 'Plain', goal: 'Hello there', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: { kind: 'template', messageGoal: 'Hello there', templateName: 'plain_notice', templateLanguage: 'en_US' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await h.orchestrator.startDispatchInBackground(plain.campaign.id);
    expect(templateComponents(h.bodies, '201001112233').some((c) => c.type === 'body')).toBe(false);

    // A legacy multi-variable campaign is provably invalid against the
    // synced body, so creation fails fast and nothing is sent or persisted.
    await expectRejects(h.orchestrator.createCampaign({
      name: 'Legacy multi', goal: 'Hello there', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: { kind: 'template', messageGoal: 'Hello there', templateName: 'order_update', templateLanguage: 'en_US' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /templateVariables/);
    expect(h.bodies.filter((b) => isRecord(b.template) && b.template.name === 'order_update')).toHaveLength(0);
    h.memoryStore.close();
  });
});

describe('#417 max pass: variable precedence and component completeness', () => {
  test('precedence: per-recipient explicit beats campaign explicit beats contact field', () => {
    const contact = { name: 'Ahmed Ali', phoneNumber: '201001112233', stage: 'lead', chatId: AHMED };
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'amount' }],
      contact, explicitValues: { amount: 'campaign' },
    })).toEqual(['campaign']);
    // Contact bindings can be overridden by an explicit value named for the field.
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'contact', field: 'first_name' }],
      contact, explicitValues: { first_name: 'Override' },
    })).toEqual(['Override']);
    // Explicit bindings named for a contact field fall back to the contact value.
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'name' }],
      contact, explicitValues: {},
    })).toEqual(['Ahmed Ali']);
    // An empty explicit value counts as absent and falls back instead of sending blank.
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'name' }],
      contact, explicitValues: { name: '   ' },
    })).toEqual(['Ahmed Ali']);
  });

  test('campaign creation rejects explicit values no binding references (typo guard)', async () => {
    const h = harness();
    await h.orchestrator.syncMetaTemplates();
    await expectRejects(h.orchestrator.createCampaign({
      name: 'Typo', goal: 'Order update', transport: 'meta-cloud',
      richContent: { ...orderContent, templateVariableValues: { amout: '9' } },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /amout/);
    h.memoryStore.close();
  });

  test('header media and header text variables are validated and bound from the synced template', async () => {
    const h = harness();
    h.setPages([{ data: [providerTemplate({
      name: 'media_offer',
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Hi {{1}}' },
      ],
    })] }]);
    await h.orchestrator.syncMetaTemplates();
    const base = {
      kind: 'template' as const, messageGoal: 'Offer', templateName: 'media_offer', templateLanguage: 'en_US',
      templateVariables: [{ source: 'contact' as const, field: 'first_name' as const }],
    };
    await expectRejects(h.orchestrator.createCampaign({
      name: 'No media', goal: 'Offer', transport: 'meta-cloud', richContent: base,
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /header/i);
    const created = await h.orchestrator.createCampaign({
      name: 'With media', goal: 'Offer', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: { ...base, templateHeaderMediaUrl: 'https://example.com/offer.png' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await h.orchestrator.startDispatchInBackground(created.campaign.id);
    const header = templateComponents(h.bodies, '201001112233').find((c) => c.type === 'header');
    expect(header?.parameters).toEqual([{ type: 'image', image: { link: 'https://example.com/offer.png' } }]);
    h.memoryStore.close();
  });

  test('header text variable resolves per recipient and fails only the unbound recipient', async () => {
    const h = harness();
    h.setPages([{ data: [providerTemplate({
      name: 'greet',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Hello {{1}}' },
        { type: 'BODY', text: 'Your code is {{1}}' },
      ],
    })] }]);
    await h.orchestrator.syncMetaTemplates();
    const created = await h.orchestrator.createCampaign({
      name: 'Greet', goal: 'Greet', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: {
        kind: 'template', messageGoal: 'Greet', templateName: 'greet', templateLanguage: 'en_US',
        templateHeaderVariable: { source: 'explicit', name: 'salutation' },
        templateVariables: [{ source: 'explicit', name: 'code' }],
      },
      templateVariableValuesByChatId: {
        [AHMED]: { salutation: 'Mr. Ahmed', code: 'A1' },
        [SARA]: { code: 'S2' },
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await h.orchestrator.startDispatchInBackground(created.campaign.id);
    const header = templateComponents(h.bodies, '201001112233').find((c) => c.type === 'header');
    expect(header?.parameters).toEqual([{ type: 'text', text: 'Mr. Ahmed' }]);
    const sara = h.memoryStore.getBroadcastStore().listRecipients(created.campaign.id).find((r) => r.chatId === SARA);
    expect(sara?.status).toBe('failed');
    expect(sara?.error).toMatch(/salutation/);
    h.memoryStore.close();
  });

  test('URL button variables require a parameter and resolve {{name}} placeholders per recipient', async () => {
    const h = harness();
    h.setPages([{ data: [providerTemplate({
      name: 'track',
      components: [
        { type: 'BODY', text: 'Track order {{1}}' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track', url: 'https://example.com/track/{{1}}' }] },
      ],
    })] }]);
    await h.orchestrator.syncMetaTemplates();
    const base = {
      kind: 'template' as const, messageGoal: 'Track', templateName: 'track', templateLanguage: 'en_US',
      templateVariables: [{ source: 'explicit' as const, name: 'order_id' }],
    };
    await expectRejects(h.orchestrator.createCampaign({
      name: 'No button', goal: 'Track', transport: 'meta-cloud', richContent: base,
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    }), /button/i);
    const created = await h.orchestrator.createCampaign({
      name: 'Track', goal: 'Track', transport: 'meta-cloud', approvalMode: 'autonomous',
      richContent: { ...base, templateButtons: [{ type: 'url', text: 'Track', urlOrPayload: '{{order_id}}' }] },
      templateVariableValuesByChatId: { [AHMED]: { order_id: 'A-100' }, [SARA]: { order_id: 'S-200' } },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await h.orchestrator.startDispatchInBackground(created.campaign.id);
    const button = templateComponents(h.bodies, '201007778899').find((c) => c.type === 'button');
    expect(button?.parameters).toEqual([{ type: 'text', text: 'S-200' }]);
    h.memoryStore.close();
  });
});

function signedTemplateWebhook(value: unknown) {
  const body = JSON.stringify(value);
  const secret = ['app', 'secret', 'test'].join('-');
  return new Request('https://local.example/webhooks/meta', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') },
    body,
  });
}

describe('#417 slice 2: webhook template events', () => {
  test('message_template_status_update and quality updates become typed events', async () => {
    const events: MetaCloudWebhookEvent[] = [];
    const client = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0', phoneNumberId: '123456789', businessAccountId: WABA,
        accessToken: ['meta', 'token', 'test'].join('-'),
        appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token',
      },
      now: () => NOW,
      onEvent: (event) => { events.push(event); },
    });
    const statusPayload = {
      object: 'whatsapp_business_account',
      entry: [{ id: WABA, changes: [{ field: 'message_template_status_update', value: {
        event: 'PAUSED', message_template_id: 'tpl-1', message_template_name: 'order_update',
        message_template_language: 'en_US', reason: 'QUALITY',
      } }] }],
    };
    expect((await client.handleWebhookPost(signedTemplateWebhook(statusPayload))).status).toBe(200);
    expect(events).toEqual([{
      kind: 'template_status_update', templateName: 'order_update', languageCode: 'en_US',
      providerStatus: 'PAUSED', providerTemplateId: 'tpl-1', reason: 'QUALITY',
    }]);
    // A different status for the same template is a new event, not a dedupe hit.
    const approvedPayload = structuredClone(statusPayload);
    const change = approvedPayload.entry[0]?.changes[0];
    if (change) change.value.event = 'APPROVED';
    expect((await client.handleWebhookPost(signedTemplateWebhook(approvedPayload))).status).toBe(200);
    expect(events).toHaveLength(2);
    const qualityPayload = {
      object: 'whatsapp_business_account',
      entry: [{ id: WABA, changes: [{ field: 'message_template_quality_update', value: {
        message_template_id: 'tpl-1', message_template_name: 'order_update',
        message_template_language: 'en_US', previous_quality_score: 'GREEN', new_quality_score: 'YELLOW',
      } }] }],
    };
    expect((await client.handleWebhookPost(signedTemplateWebhook(qualityPayload))).status).toBe(200);
    expect(events[2]).toMatchObject({ kind: 'template_quality_update', qualityScore: 'YELLOW' });
  });
});

describe('#417 slice 2: API, MCP and doctor parity', () => {
  test('GET/POST /api/broadcasts/templates list and sync', async () => {
    const h = harness();
    const app = new Hono();
    registerBroadcastRoutes(app, { store: h.memoryStore.getBroadcastStore(), orchestrator: h.orchestrator });
    const sync = await app.request('/api/broadcasts/templates/sync', { method: 'POST' });
    expect(sync.status).toBe(200);
    const list = await app.request('/api/broadcasts/templates');
    expect(list.status).toBe(200);
    const payload: unknown = await list.json();
    expect(isRecord(payload)).toBe(true);
    if (!isRecord(payload) || !Array.isArray(payload.templates)) throw new Error('Expected templates list');
    expect(payload.templates).toHaveLength(1);
    expect(payload.sync).toMatchObject({ lastSyncComplete: true });
    h.setListFailure(503);
    const failed = await app.request('/api/broadcasts/templates/sync', { method: 'POST' });
    expect(failed.status).toBe(502);
    h.memoryStore.close();
  });

  test('MCP exposes list and sync tools bound to the orchestrator', async () => {
    const h = harness();
    const list = broadcastTools.find((tool) => tool.name === 'whatsapp_list_meta_templates');
    const sync = broadcastTools.find((tool) => tool.name === 'whatsapp_sync_meta_templates');
    expect(list?.readOnly).toBe(true);
    expect(sync?.readOnly).toBe(false);
    if (!list || !sync) throw new Error('Expected template MCP tools to be registered');
    const ctx: McpToolContext = {
      memoryStore: h.memoryStore,
      whatsappClient: { getState: () => ({ state: 'connected', updatedAt: NOW }) },
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), h.memoryStore),
      getDelivery: () => { throw new Error('not used'); },
      broadcastOrchestrator: h.orchestrator,
    };
    await sync.handler({}, ctx);
    const listed = await list.handler({}, ctx);
    expect(isRecord(listed) && Array.isArray(listed.templates) && listed.templates.length).toBe(1);
    h.memoryStore.close();
  });

  test('doctor warns about never-synced and non-sendable Meta templates', async () => {
    const base = {
      bunVersion: '1.3.0',
      env: {
        WHATSAPP_TRANSPORT: 'meta-cloud', META_CLOUD_GRAPH_VERSION: 'v21.0',
        META_CLOUD_PHONE_NUMBER_ID: '1', META_CLOUD_BUSINESS_ACCOUNT_ID: '2',
        META_CLOUD_ACCESS_TOKEN: 'x', META_CLOUD_APP_SECRET: 'y',
        META_CLOUD_VERIFY_TOKEN: 'z', AGENT_AUTOPILOT_BRAND_ID: 'b',
        GEMINI_API_KEY: 'k',
      },
      openStorage: () => 0, uiBuilt: () => true,
      gcloudAuthenticated: async () => true, sessionPaired: () => false,
    };
    const never = await runDoctor({ ...base, metaTemplateHealth: () => ({ total: 0, nonSendable: [] }) });
    expect(never.checks.some((c) => c.id === 'meta-templates' && c.level === 'warn')).toBe(true);
    const paused = await runDoctor({
      ...base,
      metaTemplateHealth: () => ({ lastSyncAt: Date.now(), total: 2, nonSendable: [{ name: 'order_update', language: 'en_US', status: 'paused' }] }),
    });
    const check = paused.checks.find((c) => c.id === 'meta-templates');
    expect(check?.level).toBe('warn');
    expect(check?.detail).toContain('order_update');
    const healthy = await runDoctor({
      ...base,
      metaTemplateHealth: () => ({ lastSyncAt: Date.now(), total: 2, nonSendable: [] }),
    });
    expect(healthy.checks.find((c) => c.id === 'meta-templates')?.level).toBe('pass');
  });
});
