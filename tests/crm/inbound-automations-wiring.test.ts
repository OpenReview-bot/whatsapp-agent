import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFableWhatsAppAgent } from '../../src/index';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

describe('CRM Inbound Automations Runtime Wiring', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('executes enabled CRM automation rules on inbound message bursts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'crm-auto-wiring-'));
    tempDirs.push(dataDir);

    const agent = await createFableWhatsAppAgent({
      dataDir,
      autoConnect: false,
      port: 0,
      capabilityModel: llmProviderFromGeminiStub({
        generateContent: async () => ({ text: '{}' }),
      }),
    });

    try {
      agent.coordinator.processInboundMessage = async () => ({
        decision: {
          action: 'ignore',
          shouldReply: false,
          replyText: '',
          reasoning: 'test stub',
          confidence: 1,
          intent: 'test_stub',
          sentiment: 'neutral',
          extractedFacts: [],
          simulatedDelayMs: 0,
        },
        shouldSendImmediately: false,
      });

      const crm = agent.memoryStore.getCrmStore();
      const rule = crm.createAutomation({
        name: 'Auto-tag VIP inquiries',
        trigger: { type: 'keyword_contains', keywords: ['vip'] },
        actions: [
          { type: 'add_tag', tagName: 'vip' },
          { type: 'set_stage', stage: 'qualified' },
          { type: 'set_agent_mode', mode: 'human' },
        ],
        enabled: true,
      });

      const chatId = '201001112233@s.whatsapp.net';
      agent.burstAccumulator.push({
        id: 'msg-auto-1',
        chatId,
        sender: chatId,
        senderName: 'Test Lead',
        text: 'Hello, I need vip pricing details',
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      });

      await agent.burstAccumulator.flush(chatId);

      const tags = crm.getContactTags(chatId);
      expect(tags.some((tag) => tag.name === 'vip')).toBe(true);
      expect(agent.memoryStore.getDossier(chatId)?.stage).toBe('qualified');

      const updatedRule = crm.listAutomations().find((r) => r.id === rule.id);
      expect(updatedRule?.runCount).toBe(1);
    } finally {
      await agent.shutdown();
    }
  });

  // #415: the turn must learn whether an automation already replied, so the moderator stands down.
  test('threads automationReplied into the turn only when an automation sent a reply', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'crm-auto-standdown-'));
    tempDirs.push(dataDir);

    const agent = await createFableWhatsAppAgent({
      dataDir,
      autoConnect: false,
      port: 0,
      capabilityModel: llmProviderFromGeminiStub({
        generateContent: async () => ({ text: '{}' }),
      }),
    });

    try {
      const deliveries: Array<{ automationReplied?: boolean; automation?: { disposition: string } } | undefined> = [];
      agent.coordinator.processInboundMessage = async (_msg, delivery) => {
        deliveries.push(delivery);
        return {
          decision: {
            action: 'ignore',
            intent: 'test_stub',
            reasoning: 'test stub',
            confidence: 1,
            simulatedDelayMs: 0,
          },
          shouldSendImmediately: false,
        };
      };

      const crm = agent.memoryStore.getCrmStore();
      crm.createAutomation({
        name: 'Price list auto-reply',
        trigger: { type: 'keyword_contains', keywords: ['price'] },
        actions: [{ type: 'send_text', text: 'Here is our price list.' }],
        enabled: true,
      });
      crm.createAutomation({
        name: 'Tag VIP inquiries',
        trigger: { type: 'keyword_contains', keywords: ['vip'] },
        actions: [{ type: 'add_tag', tagName: 'vip' }],
        enabled: true,
      });

      const chatId = '201001112244@s.whatsapp.net';
      // Production ingress creates the chat before the burst runs; mirror that here.
      agent.memoryStore.setChatMode(chatId, 'autopilot');
      agent.burstAccumulator.push({
        id: 'msg-auto-price',
        chatId,
        sender: chatId,
        senderName: 'Test Lead',
        text: 'What is the price?',
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      });
      await agent.burstAccumulator.flush(chatId);

      agent.burstAccumulator.push({
        id: 'msg-auto-vip',
        chatId,
        sender: chatId,
        senderName: 'Test Lead',
        text: 'I am a vip customer',
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      });
      await agent.burstAccumulator.flush(chatId);

      expect(deliveries).toHaveLength(2);
      expect(deliveries[0]?.automationReplied).toBe(true);
      // No live transport in this harness: the dispatch is dispatched or unknown, never failed.
      expect(['dispatched', 'unknown']).toContain(deliveries[0]?.automation?.disposition);
      expect(deliveries[1]?.automationReplied).toBe(false);
      expect(deliveries[1]?.automation?.disposition).toBe('none');
    } finally {
      await agent.shutdown();
    }
  });
});
