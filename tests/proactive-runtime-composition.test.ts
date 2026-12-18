import { closeTestRuntime } from './helpers/close-test-runtime';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { createFableWhatsAppAgent } from '../src/index';
import type { ChatMessage } from '../src/domain/types';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const META_CONFIG = {
  graphVersion: 'v23.0',
  phoneNumberId: '12345678901',
  businessAccountId: '98765432101',
  accessToken: 'test-only-access',
  appSecret: 'test-only-secret',
  webhookVerifyToken: 'test-only-verify'
};
const JID = '201011122233@s.whatsapp.net';

const SALES_HESITATION_MODEL = llmProviderFromGeminiStub({
  generateContent: async () => ({
    text: JSON.stringify({
      replyText: 'خد وقتك، وأنا معاك لو عندك أي سؤال.',
      nextStage: 'objection_handling', recommendedSkus: [], appliedDiscountPct: 0,
      // Due a few milliseconds out, so the scheduler runs on the real clock the send ledger checks.
      needsHumanApproval: false, followUpInHours: 0.000_001, nextBestAction: 'Follow up shortly'
    })
  })
});

function salesMessage(id: string): ChatMessage {
  return { id, chatId: JID, sender: JID, text: 'هفكر وارد عليك بكرة', timestamp: Date.now(), isFromMe: false, type: 'text' };
}

function postSignedText(agent: Awaited<ReturnType<typeof createFableWhatsAppAgent>>, id: string, text: string) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: META_CONFIG.businessAccountId, changes: [{
      field: 'messages', value: {
        messaging_product: 'whatsapp',
        metadata: { phone_number_id: META_CONFIG.phoneNumberId },
        messages: [{ id, from: JID.split('@')[0], timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }]
      }
    }] }]
  });
  const signature = 'sha256=' + createHmac('sha256', META_CONFIG.appSecret).update(body).digest('hex');
  return agent.app.request('/webhooks/meta', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body
  });
}

describe('B2 A08 to S01 official Meta runtime composition', () => {
  test('schedules one approved follow-up as a durable native-wamid S01 template intent', async () => {
    const transportRequests: unknown[] = [];
    const consentAt = Date.now() - 60_000;
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:',
      autoConnect: false,
      transport: 'meta-cloud',
      capabilityAutopilotBrandId: 'store',
      metaCloud: {
        config: META_CONFIG,
        fetch: async (_url, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected a JSON transport payload');
          transportRequests.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.proactive-one' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      },
      proactiveEligibility: async (trigger, now) => ({
        now,
        channel: 'meta-cloud',
        optIn: true,
        optedInAtMs: consentAt,
        templateApproved: true,
        template: { name: 'order_followup', languageCode: 'en_US' },
        timeZone: 'Africa/Cairo',
        quietHours: { from: 0, to: 0 },
        contactJid: JID,
        relevance: {
          relevant: true,
          sourceWorkflowId: trigger.sourceWorkflowId,
          verifiedAtMs: now - 1000,
          expiresAtMs: now + 30 * 60_000
        }
      })
    });
    try {
      const recipientDirectory = agent.recipientDirectory;
      if (!recipientDirectory) throw new Error('Expected recipientDirectory');
      const alias = recipientDirectory.observeAlias({ brandId: 'store', jid: JID });
      const now = Date.now();
      const triggerId = agent.capabilities.followups.schedule({
        brandId: 'store',
        contactId: alias.contactId,
        reason: 'Order status update',
        sourceWorkflowId: 'order-441',
        consentRef: 'crm-optin-20261108',
        templateRef: 'order_followup',
        dueAt: now - 1000
      });
      expect(agent.proactiveScheduler).toBeDefined();
      const proactiveScheduler = agent.proactiveScheduler;
      if (!proactiveScheduler) throw new Error('Expected proactiveScheduler');
      const first = await proactiveScheduler.runOnce(now);
      expect(first.find(result => result.triggerId === triggerId)?.status).toBe('sent');
      expect(transportRequests).toHaveLength(1);
      expect(transportRequests[0]).toMatchObject({ type: 'template', template: { name: 'order_followup' } });
      const persisted = agent.capabilities.followups.get(triggerId);
      expect(persisted?.status).toBe('sent');
      expect(persisted?.receiptId).toBe('wamid.proactive-one');
      const intent = agent.memoryStore.getSendLedger().getBySource({
        sourceKind: 'autopilot',
        sourceId: 'a08:' + triggerId,
        sourceRevision: 1,
        actionKind: 'template'
      });
      expect(intent?.state).toBe('accepted');
      expect(intent?.recipientBinding?.jid).toBe(JID);
      expect(intent?.nativeMessageId).toBe('wamid.proactive-one');
      await proactiveScheduler.runOnce(now + 1000);
      expect(transportRequests).toHaveLength(1);
    } finally {
      agent.inboundPlanner?.close();
      await closeTestRuntime(agent);
    }
  });

  test('revoked live consent leaves a terminal failed intent and never contacts Meta', async () => {
    let evidenceChecks = 0;
    // #413: the background phone-health poller reads Graph at startup; the
    // consent invariant is that no message send is ever attempted.
    let networkCalls = 0;
    const consentAt = Date.now() - 60_000;
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false,
      transport: 'meta-cloud', capabilityAutopilotBrandId: 'store',
      metaCloud: {
        config: META_CONFIG,
        fetch: async (url: string | URL | Request, init?: RequestInit) => {
          const target = url instanceof Request ? url.url : url.toString();
          if (init?.method === 'POST' && target.includes('/messages')) networkCalls++;
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.forbidden' }] }));
        }
      },
      proactiveEligibility: async (trigger, now) => ({
        now, channel: 'meta-cloud',
        optIn: ++evidenceChecks === 1,
        optedInAtMs: consentAt,
        templateApproved: true,
        template: { name: 'order_followup', languageCode: 'en_US' },
        timeZone: 'Africa/Cairo', quietHours: { from: 0, to: 0 },
        contactJid: JID,
        relevance: {
          relevant: true, sourceWorkflowId: trigger.sourceWorkflowId,
          verifiedAtMs: now - 1000, expiresAtMs: now + 30 * 60_000
        }
      })
    });
    try {
      const recipientDirectory = agent.recipientDirectory;
      if (!recipientDirectory) throw new Error('Expected recipientDirectory');
      const contact = recipientDirectory.observeAlias({ brandId: 'store', jid: JID });
      const triggerId = agent.capabilities.followups.schedule({
        brandId: 'store', contactId: contact.contactId,
        reason: 'Status', sourceWorkflowId: 'order-442',
        consentRef: 'crm-optin-442', templateRef: 'order_followup',
        dueAt: Date.now() - 1000
      });
      const proactiveScheduler = agent.proactiveScheduler;
      if (!proactiveScheduler) throw new Error('Expected proactiveScheduler');
      const result = await proactiveScheduler.runOnce();
      expect(result.find(value => value.triggerId === triggerId)?.status).toBe('skipped');
      expect(agent.capabilities.followups.get(triggerId)?.status).toBe('cancelled');
      expect(agent.capabilities.followups.get(triggerId)?.decisionReason).toBe('template_policy_denied');
      expect(evidenceChecks).toBe(2);
      expect(networkCalls).toBe(0);
      const intent = agent.memoryStore.getSendLedger().getBySource({
        sourceKind: 'autopilot', sourceId: 'a08:' + triggerId,
        sourceRevision: 1, actionKind: 'template'
      });
      expect(intent?.state).toBe('failed');
    } finally {
      agent.stopProactiveScheduler();
      await closeTestRuntime(agent);
    }
  });

  test('signed inbound STOP cancels the contact follow-up and records permanent opt-out', async () => {
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, transport: 'meta-cloud',
      capabilityAutopilotBrandId: 'store',
      metaCloud: { config: META_CONFIG },
      proactiveEligibility: async (trigger, now) => ({
        now, channel: 'meta-cloud', optIn: true, optedInAtMs: now - 1000,
        templateApproved: true, template: { name: 'order_followup', languageCode: 'en_US' },
        contactJid: JID, timeZone: 'Africa/Cairo', quietHours: { from: 0, to: 0 },
        relevance: { relevant: true, sourceWorkflowId: trigger.sourceWorkflowId,
          verifiedAtMs: now - 1000, expiresAtMs: now + 30 * 60_000 }
      })
    });
    try {
      const recipientDirectory = agent.recipientDirectory;
      if (!recipientDirectory) throw new Error('Expected recipientDirectory');
      const contact = recipientDirectory.observeAlias({ brandId: 'store', jid: JID });
      const input = {
        brandId: 'store', contactId: contact.contactId, reason: 'Pending confirmation',
        sourceWorkflowId: 'order-443', consentRef: 'consent-443',
        templateRef: 'order_followup', dueAt: Date.now() + 60_000
      };
      const triggerId = agent.capabilities.followups.schedule(input);
      const receipt = await postSignedText(agent, 'wamid.stop-one', 'STOP');
      expect(receipt.status).toBe(200);
      expect(agent.capabilities.followups.get(triggerId)?.status).toBe('cancelled');
      expect(agent.capabilities.followups.get(triggerId)?.decisionReason).toBe('opted_out');
      expect(() => agent.capabilities.followups.schedule({
        ...input, reason: 'Should never schedule'
      })).toThrow(/opted out/i);
    } finally {
      agent.stopProactiveScheduler();
      await closeTestRuntime(agent);
    }
  });

  test('delivers a sales follow-up as an approved template and cancels it when the customer writes first', async () => {
    const transportRequests: unknown[] = [];
    const consentAt = Date.now() - 60_000;
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, transport: 'meta-cloud',
      capabilityAutopilotBrandId: 'store',
      capabilityModel: SALES_HESITATION_MODEL,
      metaCloud: {
        config: META_CONFIG,
        fetch: async (_url, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected a JSON transport payload');
          transportRequests.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ messages: [{ id: 'wamid.sales-followup' }] }), {
            status: 200, headers: { 'Content-Type': 'application/json' }
          });
        }
      },
      proactiveEligibility: async (trigger, now) => ({
        now, channel: 'meta-cloud', optIn: true, optedInAtMs: consentAt,
        templateApproved: true, template: { name: 'sales_followup', languageCode: 'ar' },
        contactJid: JID, timeZone: 'Africa/Cairo', quietHours: { from: 0, to: 0 },
        relevance: { relevant: true, sourceWorkflowId: trigger.sourceWorkflowId,
          verifiedAtMs: now - 1000, expiresAtMs: now + 30 * 60_000 }
      })
    });
    try {
      const { recipientDirectory, proactiveScheduler } = agent;
      const salesAgent = agent.capabilities.salesAgent;
      if (!recipientDirectory || !proactiveScheduler || !salesAgent) throw new Error('Expected the proactive sales runtime');
      const contact = recipientDirectory.observeAlias({ brandId: 'store', jid: JID });
      agent.capabilities.salesPipeline.saveConfig('store', { enabled: true, followUpTemplate: 'sales_followup' });

      await salesAgent.handleTurn({ brandId: 'store', message: salesMessage('wamid.hesitate-1') });
      const [delivered] = agent.capabilities.followups.listDue(Number.MAX_SAFE_INTEGER);
      if (!delivered) throw new Error('Expected a scheduled sales follow-up');
      expect(delivered.contactId).toBe(contact.contactId);
      const results = await proactiveScheduler.runOnce(delivered.dueAt);
      expect(results.find(result => result.triggerId === delivered.triggerId)).toMatchObject({ status: 'sent' });
      expect(transportRequests).toEqual([expect.objectContaining({ type: 'template', template: expect.objectContaining({ name: 'sales_followup' }) })]);

      await salesAgent.handleTurn({ brandId: 'store', message: salesMessage('wamid.hesitate-2') });
      const [pending] = agent.capabilities.followups.listDue(Number.MAX_SAFE_INTEGER);
      if (!pending) throw new Error('Expected a second scheduled sales follow-up');
      expect((await postSignedText(agent, 'wamid.customer-reply', 'تمام هبعتلك بكرة')).status).toBe(200);
      expect(agent.capabilities.followups.get(pending.triggerId)).toMatchObject({ status: 'cancelled', decisionReason: 'customer_replied' });
    } finally {
      agent.stopProactiveScheduler();
      agent.inboundPlanner?.close();
      await closeTestRuntime(agent);
    }
  });

  test('a Baileys runtime schedules no sales follow-up it cannot send and says why', async () => {
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:', autoConnect: false, capabilityModel: SALES_HESITATION_MODEL
    });
    try {
      const salesAgent = agent.capabilities.salesAgent;
      if (!salesAgent) throw new Error('Expected the sales agent');
      agent.capabilities.salesPipeline.saveConfig('store', { enabled: true, followUpTemplate: 'sales_followup' });
      const turn = await salesAgent.handleTurn({ brandId: 'store', message: salesMessage('baileys-1') });
      expect(turn.decision.reasoning).toContain('[Follow-up not scheduled: proactive_delivery_off]');
      expect(agent.capabilities.followups.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
    } finally {
      await closeTestRuntime(agent);
    }
  });

  test('leaves proactive sending disabled without a trusted eligibility source', async () => {
    const agent = await createFableWhatsAppAgent({
      dataDir: ':memory:',
      autoConnect: false,
      capabilityAutopilotBrandId: 'store',
      transport: 'meta-cloud',
      metaCloud: { config: META_CONFIG }
    });
    try {
      expect(agent.proactiveScheduler).toBeUndefined();
    } finally {
      await closeTestRuntime(agent);
    }
  });
});
