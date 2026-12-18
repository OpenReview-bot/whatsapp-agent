import { describe, expect, it } from 'bun:test';
import { AgentTurnCoordinator } from '../src/agent/turn-coordinator';
import type { AutonomousOperator } from '../src/agent/autonomous-operator';
import type { ModeratorAgent } from '../src/ai/moderator-agent';
import type { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';

// #332: the turn owns the chat until its last bubble is accepted. Delivery now runs inside the same
// per-chat lock, so a second message from the same chat cannot be decided while the first reply is
// still going out.
const CHAT = '201010000332@s.whatsapp.net';
const first: ChatMessage = { id: 'in-1', chatId: CHAT, sender: 'contact', text: 'عايز الباقة', type: 'text', timestamp: 1, isFromMe: false };
const second: ChatMessage = { id: 'in-2', chatId: CHAT, sender: 'contact', text: 'لا خلاص مش عايز', type: 'text', timestamp: 2, isFromMe: false };

function fixtures() {
  const events: string[] = [];
  const reply = { decision: { action: 'reply' as const, intent: 'general_faq', replyText: 'الباقة بـ 5000', confidence: 1, reasoning: 'base', simulatedDelayMs: 0 }, shouldSendImmediately: true };
  const moderator: Pick<ModeratorAgent, 'processInboundMessage'> = {
    processInboundMessage: async (message: ChatMessage) => {
      events.push(`decided:${message.id}`);
      return reply;
    },
  };
  const memory: Pick<MemoryStore, 'getChat'> = {
    getChat: (chatId: string) => ({ id: chatId, name: 'Test', lastMessage: '', lastTimestamp: 1, unreadCount: 0, isGroup: false, agentMode: 'autopilot' as const }),
  };
  const operator: Pick<AutonomousOperator, 'resolve'> = { resolve: async () => ({ status: 'answered' as const, reply: '', workflowId: 'flow', evidence: [] }) };
  return { events, moderator, memory, operator };
}

function coordinator(f: ReturnType<typeof fixtures>, turnTimeoutMs = 5_000) {
  return new AgentTurnCoordinator(
    { moderator: f.moderator, memory: f.memory, operator: f.operator, brandId: 'shop_1', enabled: false },
    { turnTimeoutMs },
  );
}

describe('delivery inside the per-chat turn lock (#332)', () => {
  it('does not decide the next message until the first reply has finished delivering', async () => {
    const f = fixtures();
    const handler = coordinator(f);
    const order: string[] = [];

    const delivering = handler.processInboundMessage(first, undefined, async () => {
      order.push('deliver:start');
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push('deliver:end');
    });
    const next = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return handler.processInboundMessage(second);
    })();

    await Promise.all([delivering, next]);

    // The second turn is decided only after the first reply finished going out.
    expect(order).toEqual(['deliver:start', 'deliver:end']);
    expect(f.events).toEqual(['decided:in-1', 'decided:in-2']);
  });

  it('releases the lock and reports a delivery failure, so the chat is never stuck and the turn retries', async () => {
    const f = fixtures();
    const handler = coordinator(f);

    // The failure has to reach the caller: it is what releases the inbound jobs for a retry. A swallowed
    // delivery error completes the turn with nothing sent, and the customer is never answered.
    let failure: unknown;
    try {
      await handler.processInboundMessage(first, undefined, async () => {
        throw new Error('transport offline');
      });
    } catch (err: unknown) {
      failure = err;
    }
    expect(failure instanceof Error ? failure.message : '').toBe('transport offline');

    // A following turn still runs: the lock was released after the failed delivery.
    await handler.processInboundMessage(second);
    expect(f.events).toEqual(['decided:in-1', 'decided:in-2']);
  });

  it('keeps the old behaviour for callers that pass no delivery', async () => {
    const f = fixtures();
    const handler = coordinator(f);

    const result = await handler.processInboundMessage(first);

    expect(result.shouldSendImmediately).toBe(true);
    expect(f.events).toEqual(['decided:in-1']);
  });
});
