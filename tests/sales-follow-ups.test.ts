import { Database } from 'bun:sqlite';
import { describe, expect, spyOn, test } from 'bun:test';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { join } from 'node:path';
import { testDataDir } from './helpers/test-data-dir';
import { FollowUpOptedOutError, FollowUpStore } from '../src/agent/follow-ups';
import { Hono } from 'hono';
import { createCapabilities, registerCapabilityRoutes } from '../src/agent/capabilities-api';
import { InvalidSalesConfigError, SalesAgent, SalesCatalogStore, SalesPipelineStore } from '../src/sales';
import { scheduleSalesFollowUp, type SalesFollowUpContactResolver } from '../src/sales/follow-up-routing';
import { isRecord } from '../src/mcp/records';
import type { ChatMessage } from '../src/domain/types';

const JID = '201001234567@s.whatsapp.net';
const CONTACT_ID = '3f1c2a4e-7b8d-4e2f-9a1b-5c6d7e8f9a0b';
const directoryContact: SalesFollowUpContactResolver = () => ({ contactId: CONTACT_ID });
const followUp = { brandId: 'store', chatId: JID, reason: 'متابعة عرض', dueAt: Date.now() + 3_600_000, sourceWorkflowId: 'sales:chat:m1' };

function withStore(run: (store: FollowUpStore) => void): void {
  const store = new FollowUpStore({ dbPath: ':memory:' });
  try {
    run(store);
  } finally {
    store.close();
  }
}

function hesitationMessage(id: string): ChatMessage {
  return { id, chatId: JID, sender: JID, text: 'هفكر وارد عليك بكرة', timestamp: Date.now(), isFromMe: false, type: 'text' };
}

function hesitationModel(followUpInHours = 12) {
  return {
    generateContent: async () => ({
      text: JSON.stringify({
        replyText: 'خد وقتك، وأنا هنا لو عندك أي سؤال.',
        nextStage: 'objection_handling',
        recommendedSkus: [],
        appliedDiscountPct: 0,
        needsHumanApproval: false,
        followUpInHours,
        nextBestAction: 'Follow up tomorrow'
      })
    })
  };
}

function salesAgent(resolveFollowUpContact?: SalesFollowUpContactResolver, followUpInHours?: number) {
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const followups = new FollowUpStore({ dbPath: ':memory:' });
  pipeline.saveConfig('store', { enabled: true, followUpTemplate: 'sales_followup' });
  const agent = new SalesAgent({ model: llmProviderFromGeminiStub(hesitationModel(followUpInHours)), catalog, pipeline, followups, resolveFollowUpContact });
  return { agent, followups, close: () => { catalog.close(); pipeline.close(); followups.close(); } };
}

function scheduleThroughTool(
  caps: ReturnType<typeof createCapabilities>, idempotencyKey: string, input: Record<string, unknown> = { reason: 'call back', delayHours: 4 }
) {
  const workflowId = caps.journal.createWorkflow({ brandId: 'default', contactId: JID, goal: 'Follow up a hesitant lead' });
  return caps.registry.run({ brandId: 'default', workflowId, idempotencyKey, toolName: 'sales.schedule_followup', input });
}

const ownerToken = ['owner', 'secret', 'token'].join('-');
const headers = { 'x-agent-owner-token': ownerToken, 'content-type': 'application/json' };

function app(caps: ReturnType<typeof createCapabilities>): Hono {
  const server = new Hono();
  registerCapabilityRoutes(server, caps, ownerToken);
  return server;
}

describe('FollowUpStore contact identity', () => {
  test('refuses a chat JID where a directory contact id belongs', () => {
    withStore((store) => {
      expect(() => store.schedule({
        brandId: 'store', contactId: JID, reason: 'r', dueAt: Date.now(), sourceWorkflowId: 'w'
      })).toThrow(/directory contact id/i);
    });
  });

  test('retires JID-keyed rows written by older versions instead of leaving them to fail at due time', () => {
    const dir = testDataDir('sales-fu');
    const dbPath = join(dir, 'followups.sqlite');
    new FollowUpStore({ dbPath }).close();
    const raw = new Database(dbPath);
    raw.query("INSERT INTO engagement_triggers(trigger_id,brand_id,contact_id,reason,due_at,source_workflow_id,status,updated_at) VALUES('legacy','store',?,'r',1,'w','scheduled',1)").run(JID);
    raw.close();

    const reopened = new FollowUpStore({ dbPath });
    try {
      expect(reopened.get('legacy')).toMatchObject({ status: 'cancelled', decisionReason: 'legacy_identity' });
    } finally {
      reopened.close();
    }
  });

  test('signals an opted-out contact with a typed error', () => {
    withStore((store) => {
      store.optOut('store', CONTACT_ID);
      expect(() => store.schedule({
        brandId: 'store', contactId: CONTACT_ID, reason: 'r', dueAt: Date.now(), sourceWorkflowId: 'w'
      })).toThrow(FollowUpOptedOutError);
    });
  });
});

describe('scheduleSalesFollowUp', () => {
  test('stores the follow-up under the directory contact with consent and template evidence', () => {
    withStore((store) => {
      const result = scheduleSalesFollowUp(
        { followups: store, resolveContact: directoryContact, followUpTemplate: 'sales_followup' }, followUp
      );
      if (!result.scheduled) throw new Error(`Expected a scheduled follow-up, got ${result.reason}`);
      expect(store.get(result.triggerId)).toMatchObject({
        brandId: 'store',
        contactId: CONTACT_ID,
        templateRef: 'sales_followup',
        consentRef: 'conversation:sales:chat:m1',
        sourceWorkflowId: 'sales:chat:m1',
        status: 'scheduled'
    });
    expect(store.onCustomerReply('store', CONTACT_ID)).toEqual([result.triggerId]);
    });
  });

  test.each([
    ['proactive_delivery_off', (() => ({ unavailable: 'proactive_delivery_off' })) satisfies SalesFollowUpContactResolver, 'sales_followup'],
    ['unknown_contact', (() => ({ unavailable: 'unknown_contact' })) satisfies SalesFollowUpContactResolver, 'sales_followup'],
    ['no_followup_template', directoryContact, '']
  ] as const)('records nothing and reports %s when the follow-up cannot be delivered', (reason, resolveContact, followUpTemplate) => {
    withStore((store) => {
      expect(scheduleSalesFollowUp({ followups: store, resolveContact, followUpTemplate }, followUp))
        .toEqual({ scheduled: false, reason });
      expect(store.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
    });
  });

  test.each([
    ['the chat JID', JID],
    ['the directory contact', CONTACT_ID]
  ])('reports an opt-out recorded under %s instead of failing the caller', (_label, optedOutId) => {
    withStore((store) => {
      store.optOut('store', optedOutId);
      expect(scheduleSalesFollowUp(
        { followups: store, resolveContact: directoryContact, followUpTemplate: 'sales_followup' }, followUp
      )).toEqual({ scheduled: false, reason: 'opted_out' });
    });
  });
});

describe('sales follow-up template setting', () => {
  test('keeps a valid Meta template name and refuses an invalid one', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      expect(pipeline.getConfig('store').followUpTemplate).toBe('');
      expect(pipeline.saveConfig('store', { followUpTemplate: 'sales_followup_2' }).followUpTemplate).toBe('sales_followup_2');
      for (const invalid of ['Not A Template!', '_promo', '2024_offer']) {
        expect(() => pipeline.saveConfig('store', { followUpTemplate: invalid })).toThrow(InvalidSalesConfigError);
      }
      expect(pipeline.getConfig('store').followUpTemplate).toBe('sales_followup_2');
      expect(pipeline.saveConfig('store', { followUpTemplate: '' }).followUpTemplate).toBe('');
    } finally {
      pipeline.close();
    }
  });

  test('upgrades a config table created before the template setting existed', () => {
    const dir = testDataDir('sales-fu');
    const dbPath = join(dir, 'sales.sqlite');
    const raw = new Database(dbPath);
    raw.run('CREATE TABLE sales_configs (brand_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, persona_style TEXT NOT NULL, dialect TEXT NOT NULL, max_discount_pct INTEGER NOT NULL, require_approval_above_cents INTEGER NOT NULL, auto_followup_hours INTEGER NOT NULL, value_proposition TEXT NOT NULL, guarantee_statement TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    raw.query("INSERT INTO sales_configs VALUES ('store',1,'consultative_closer','ar-EG',10,500000,24,'v','g',1)").run();
    raw.close();

    const pipeline = new SalesPipelineStore({ dbPath });
    try {
      expect(pipeline.getConfig('store')).toMatchObject({ enabled: true, followUpTemplate: '' });
      expect(pipeline.saveConfig('store', { followUpTemplate: 'sales_followup' }).followUpTemplate).toBe('sales_followup');
    } finally {
      pipeline.close();
    }
  });
});

describe('SalesAgent follow-ups', () => {
  test('schedules the promised follow-up under the directory contact', async () => {
    const { agent, followups, close } = salesAgent(directoryContact);
    try {
      const result = await agent.handleTurn({ brandId: 'store', message: hesitationMessage('m2') });
      expect(result.decision.reasoning).not.toContain('Follow-up not scheduled');
      const [due] = followups.listDue(Number.MAX_SAFE_INTEGER);
      expect(due).toMatchObject({ contactId: CONTACT_ID, templateRef: 'sales_followup', sourceWorkflowId: `sales:${JID}:m2` });
    } finally {
      close();
    }
  });

  test('keeps a fractional model delay on whole milliseconds so the scheduler can defer it', async () => {
    const { agent, followups, close } = salesAgent(directoryContact, 0.123_456);
    try {
      await agent.handleTurn({ brandId: 'store', message: hesitationMessage('m4') });
      const [due] = followups.listDue(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(due?.dueAt)).toBe(true);
    } finally {
      close();
    }
  });

  test('says why in the decision when the runtime cannot deliver a follow-up', async () => {
    const { agent, followups, close } = salesAgent();
    try {
      const result = await agent.handleTurn({ brandId: 'store', message: hesitationMessage('m3') });
      expect(result.decision.action).toBe('reply');
      expect(result.decision.reasoning).toContain('[Follow-up not scheduled: proactive_delivery_off]');
      expect(followups.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
    } finally {
      close();
    }
  });
});

describe('sales.schedule_followup tool', () => {
  test('returns the reason instead of a trigger when delivery is impossible', async () => {
    const caps = createCapabilities(':memory:');
    try {
      caps.salesPipeline.saveConfig('default', { followUpTemplate: 'sales_followup' });
      const run = await scheduleThroughTool(caps, 'fu-1');
      expect(run).toEqual({ status: 'confirmed', output: { scheduled: false, reason: 'proactive_delivery_off' } });
      expect(caps.followups.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
    } finally {
      caps.close();
    }
  });

  test('logs the refusal when the brand has no follow-up template, like the automatic path does', async () => {
    const caps = createCapabilities(':memory:');
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const run = await scheduleThroughTool(caps, 'fu-5');
      expect(run).toMatchObject({ status: 'confirmed', output: { scheduled: false, reason: 'no_followup_template' } });
      const skipped = lines
        .filter(line => line.includes('"event":"sales_followup_not_scheduled"'))
        .map((line): unknown => JSON.parse(line))
        .filter((event): event is Record<string, unknown> => isRecord(event) && event.event === 'sales_followup_not_scheduled');
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toMatchObject({ reason: 'no_followup_template', via: 'tool', level: 'info' });
      // The chat id is hashed, never logged raw.
      expect(skipped[0]?.chat).toMatch(/^[0-9a-f]{12}$/);
    } finally {
      spy.mockRestore();
      caps.close();
    }
  });

  test('reports an unresolvable configured contact without logging its identifiers or reason text', async () => {
    const caps = createCapabilities(':memory:', undefined, {
      resolveFollowUpContact: () => ({ unavailable: 'unknown_contact' })
    });
    caps.salesPipeline.saveConfig('default', { followUpTemplate: 'sales_followup' });
    const sensitiveReason = 'customer private conversation';
    const events: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((line: unknown) => {
      const text = String(line);
      if (text.includes('"event":"sales_followup_not_scheduled"')) events.push(text);
    });
    try {
      const result = await scheduleThroughTool(caps, 'fu-unavailable', { reason: sensitiveReason, delayHours: 4 });
      expect(result).toMatchObject({ status: 'confirmed', output: { scheduled: false, reason: 'unknown_contact' } });
      expect(caps.followups.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events.join('')).not.toContain(JID);
      expect(events.join('')).not.toContain(sensitiveReason);
      expect(JSON.parse(events[0] ?? '{}')).toMatchObject({ via: 'tool', reason: 'unknown_contact',
        chat: expect.stringMatching(/^[0-9a-f]{12}$/) });
    } finally {
      spy.mockRestore();
      caps.close();
    }
  });

  test('targets only the conversation that is running and refuses a chat chosen by the model', async () => {
    const resolved: string[] = [];
    const caps = createCapabilities(':memory:', undefined, {
      resolveFollowUpContact: (_brandId, chatId) => { resolved.push(chatId); return { contactId: CONTACT_ID }; }
    });
    try {
      caps.salesPipeline.saveConfig('default', { followUpTemplate: 'sales_followup' });
      const otherChat = await scheduleThroughTool(caps, 'fu-3', { chatId: '201009999999@s.whatsapp.net', reason: 'call back', delayHours: 4 })
        .then(() => undefined, (error: unknown) => error);
      expect(otherChat).toEqual(expect.objectContaining({ message: expect.stringMatching(/manifest arguments/) }));
      expect(await scheduleThroughTool(caps, 'fu-4')).toMatchObject({ status: 'confirmed', output: { scheduled: true } });
      expect(resolved).toEqual([JID]);
    } finally {
      caps.close();
    }
  });

  test('schedules under the directory contact when the runtime can deliver', async () => {
    const caps = createCapabilities(':memory:', undefined, { resolveFollowUpContact: directoryContact });
    try {
      caps.salesPipeline.saveConfig('default', { followUpTemplate: 'sales_followup' });
      const run = await scheduleThroughTool(caps, 'fu-2');
      expect(run).toMatchObject({ status: 'confirmed', output: { scheduled: true } });
      expect(caps.followups.onCustomerReply('default', CONTACT_ID)).toHaveLength(1);
    } finally {
      caps.close();
    }
  });
});

describe('follow-up HTTP surfaces', () => {
  test('rejects an invalid follow-up template instead of keeping the old value silently', async () => {
    const caps = createCapabilities(':memory:', llmProviderFromGeminiStub(hesitationModel()));
    try {
      const response = await app(caps).request('/api/brands/default/sales/config', {
        method: 'PUT', headers, body: JSON.stringify({ followUpTemplate: 'Promo_Offer' })
      });
      expect(response.status).toBe(400);
      expect(caps.salesPipeline.getConfig('default').followUpTemplate).toBe('');
    } finally {
      caps.close();
    }
  });

  test('explains why a follow-up keyed by chat JID is refused', async () => {
    const caps = createCapabilities(':memory:');
    try {
      const response = await app(caps).request('/api/brands/store/followups', {
        method: 'POST', headers,
        body: JSON.stringify({ contactId: JID, reason: 'r', dueAt: Date.now(), sourceWorkflowId: 'w' })
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Follow-ups need a directory contact id, not a chat JID' });
    } finally {
      caps.close();
    }
  });
});

describe('#290 part 2: follow-up visibility and opt-outs', () => {
  test('lists a brand\'s follow-ups newest first, with the reason one was not sent', async () => {
    const caps = createCapabilities(':memory:');
    try {
      const sent = caps.followups.schedule({ brandId: 'store', contactId: CONTACT_ID, reason: 'quote', dueAt: 1, sourceWorkflowId: 'w1', consentRef: 'c', templateRef: 't' });
      const dropped = caps.followups.schedule({ brandId: 'store', contactId: CONTACT_ID, reason: 'invoice', dueAt: 2, sourceWorkflowId: 'w2' });
      caps.followups.cancel(dropped, 'missing_consent');
      caps.followups.schedule({ brandId: 'other', contactId: CONTACT_ID, reason: 'other brand', dueAt: 3, sourceWorkflowId: 'w3' });

      const all = await (await app(caps).request('/api/brands/store/followups', { headers })).json();
      expect(all).toEqual({
        total: 2, nextOffset: null,
        items: [
          expect.objectContaining({ triggerId: dropped, status: 'cancelled', decisionReason: 'missing_consent' }),
          expect.objectContaining({ triggerId: sent, status: 'scheduled' }),
        ],
      });
      const cancelled = await (await app(caps).request('/api/brands/store/followups?status=cancelled&limit=1', { headers })).json();
      expect(cancelled).toMatchObject({ total: 1, items: [{ triggerId: dropped }] });
      expect((await app(caps).request('/api/brands/store/followups?status=lost', { headers })).status).toBe(400);
    } finally {
      caps.close();
    }
  });

  test('an opt-out sent by chat JID also covers the directory contact', async () => {
    const caps = createCapabilities(':memory:', undefined, {
      directoryContactId: (brandId, jid) => (brandId === 'store' && jid === JID ? CONTACT_ID : undefined),
    });
    try {
      const pending = caps.followups.schedule({ brandId: 'store', contactId: CONTACT_ID, reason: 'quote', dueAt: 1, sourceWorkflowId: 'w1', consentRef: 'c', templateRef: 't' });
      const response = await app(caps).request(`/api/brands/store/customers/${encodeURIComponent(JID)}/optout`, { method: 'POST', headers });
      expect(response.status).toBe(200);
      expect(caps.followups.get(pending)).toMatchObject({ status: 'cancelled', decisionReason: 'opted_out' });
      expect(caps.followups.isOptedOut('store', CONTACT_ID)).toBe(true);
      expect(caps.followups.isOptedOut('store', JID)).toBe(true);
    } finally {
      caps.close();
    }
  });
});
