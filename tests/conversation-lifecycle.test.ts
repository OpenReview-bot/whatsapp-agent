import { describe, expect, it, spyOn } from 'bun:test';
import { ConversationWorkPendingError, SqliteStore } from '../src/domain/db';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import type { SendIntentInput } from '../src/domain/send-ledger';
import type { ChatMessage, ChatSummary } from '../src/domain/types';

const CHAT = '201000000001@s.whatsapp.net';
const CHAT2 = '201000000002@s.whatsapp.net';
const MEMBER = '123e4567-e89b-42d3-a456-426614174000';

function chat(id: string, extra: Partial<ChatSummary> = {}): ChatSummary {
  return { id, name: id.split('@')[0] ?? id, unreadCount: 0, isGroup: false, agentMode: 'autopilot', ...extra };
}

function inbound(id: string, chatId: string, timestamp: number): ChatMessage {
  return { id, chatId, sender: chatId, senderName: 'Customer', text: 'hello', timestamp, isFromMe: false, type: 'text' };
}

function outbound(id: string, chatId: string, timestamp: number): ChatMessage {
  return { id, chatId, sender: 'me', text: 'reply', timestamp, isFromMe: true, type: 'text', status: 'sent' };
}

describe('conversation lifecycle store (#419)', () => {
  it('commits lifecycle events and their durable webhook rows together', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      const crm = store.getCrmStore();
      const { endpoint } = crm.createWebhook('https://example.com/events', [
        'conversation.status_changed', 'conversation.reopened', 'conversation.assigned',
      ]);
      const enqueue = crm.enqueueWebhookEvent.bind(crm);
      const failedWrite = spyOn(crm, 'enqueueWebhookEvent').mockImplementation((event, payload, options) => {
        enqueue(event, payload, options);
        throw new Error('outbox write failed');
      });
      try {
        expect(() => store.setConversationStatus(CHAT, 'resolved', 'owner', 1000)).toThrow('outbox write failed');
        expect(store.getChat(CHAT)?.conversationStatus).toBe('open');
        expect(store.listLifecycleEvents(CHAT)).toHaveLength(0);
        expect(crm.listWebhookDeliveries(endpoint.id)).toHaveLength(0);
      } finally {
        failedWrite.mockRestore();
      }
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1000);
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1100);
      store.assignConversation(CHAT, 'owner', 'owner', 1200);
      store.saveInboundMessageWithJob(inbound('live-reopen', CHAT, 2000), { createJob: false, trackLifecycle: true });
      store.saveInboundMessageWithJob(inbound('live-reopen', CHAT, 2000), { createJob: false, trackLifecycle: true });
      const pending = crm.listWebhookDeliveries(endpoint.id);
      expect(pending.map(row => row.event).toSorted()).toEqual([
        'conversation.assigned', 'conversation.reopened', 'conversation.status_changed',
      ]);
      expect(pending.every(row => row.state === 'pending')).toBe(true);
      expect(pending.find(row => row.event === 'conversation.reopened')?.payload).toMatchObject({ chatId: CHAT, messageId: 'live-reopen' });
    } finally {
      store.closeForTesting();
    }
  });

  it('defaults new chats to open/unassigned and preserves mode orthogonality', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      const saved = store.getChat(CHAT);
      expect(saved?.conversationStatus).toBe('open');
      expect(saved?.assignee).toBeUndefined();
      expect(saved?.reopenCount).toBe(0);

      const resolved = store.setConversationStatus(CHAT, 'resolved', 'owner', 1000);
      expect(resolved.ok).toBe(true);
      store.setChatMode(CHAT, 'human');
      const after = store.getChat(CHAT);
      expect(after?.conversationStatus).toBe('resolved');
      expect(after?.agentMode).toBe('human');
      expect(after?.resolvedAt).toBe(1000);

      // A plain saveChat (the message-summary path) must not clobber lifecycle state.
      store.saveChat(chat(CHAT, { agentMode: 'human', lastMessage: 'x', lastTimestamp: 2000 }));
      expect(store.getChat(CHAT)?.conversationStatus).toBe('resolved');
    } finally {
      store.closeForTesting();
    }
  });

  it('does not let a stale chat summary overwrite a newer lifecycle decision', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      const stale = store.getChat(CHAT);
      if (!stale) throw new Error('missing fixture chat');
      store.assignConversation(CHAT, 'owner', 'owner', 1000);
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1100);
      store.saveChat({ ...stale, lastMessage: 'updated preview', lastTimestamp: 1200 });
      expect(store.getChat(CHAT)).toMatchObject({
        conversationStatus: 'resolved', assignee: 'owner', lifecycleVersion: 2, lastMessage: 'updated preview',
      });
    } finally {
      store.closeForTesting();
    }
  });

  it('enforces the transition matrix and idempotent same-status writes', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      expect(store.setConversationStatus(CHAT, 'pending', 'owner', 100).ok).toBe(true);
      expect(store.setConversationStatus(CHAT, 'open', 'owner', 200).ok).toBe(true);
      expect(store.setConversationStatus(CHAT, 'resolved', 'owner', 300).ok).toBe(true);

      const forbidden = store.setConversationStatus(CHAT, 'pending', 'owner', 400);
      expect(forbidden.ok).toBe(false);
      if (!forbidden.ok) expect(forbidden.reason).toBe('invalid_transition');
      expect(store.getChat(CHAT)?.conversationStatus).toBe('resolved');

      const same = store.setConversationStatus(CHAT, 'resolved', 'owner', 500);
      expect(same.ok).toBe(true);
      if (same.ok) expect(same.changed).toBe(false);
      expect(store.getChat(CHAT)?.resolvedAt).toBe(300);

      const reopened = store.setConversationStatus(CHAT, 'open', 'owner', 600);
      expect(reopened.ok).toBe(true);
      const after = store.getChat(CHAT);
      expect(after?.reopenedAt).toBe(600);
      expect(after?.reopenCount).toBe(1);

      const missing = store.setConversationStatus('nope@s.whatsapp.net', 'open', 'owner', 700);
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.reason).toBe('not_found');
    } finally {
      store.closeForTesting();
    }
  });

  it('validates assignment against owner/roster id patterns and records events', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      expect(store.assignConversation(CHAT, 'owner', 'owner', 100).ok).toBe(true);
      expect(store.getChat(CHAT)?.assignee).toBe('owner');
      expect(store.assignConversation(CHAT, MEMBER, 'owner', 200).ok).toBe(true);
      expect(store.getChat(CHAT)?.assignee).toBe(MEMBER);

      const bad = store.assignConversation(CHAT, 'not a member!', 'owner', 300);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.reason).toBe('invalid_assignee');
      expect(store.getChat(CHAT)?.assignee).toBe(MEMBER);

      expect(store.assignConversation(CHAT, null, 'owner', 400).ok).toBe(true);
      expect(store.getChat(CHAT)?.assignee).toBeUndefined();

      const events = store.listLifecycleEvents(CHAT);
      expect(events.map((e) => e.kind)).toEqual(['unassigned', 'assigned', 'assigned']);
      expect(events[1]?.assignee).toBe(MEMBER);
    } finally {
      store.closeForTesting();
    }
  });

  it('reopens a resolved chat on inbound via a guarded update; a re-close wins over a stale guard', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1000);
      const stale = store.getChat(CHAT);
      expect(stale?.conversationStatus).toBe('resolved');

      // Owner reopens and re-closes before a stale reopen attempt lands.
      store.setConversationStatus(CHAT, 'open', 'owner', 1100);
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1200);
      const staleReopen = store.reopenResolvedConversation(CHAT, 1300, stale?.lifecycleVersion);
      expect(staleReopen).toBe(false);
      expect(store.getChat(CHAT)?.conversationStatus).toBe('resolved');
      expect(store.getChat(CHAT)?.resolvedAt).toBe(1200);

      // A fresh inbound message reopens it.
      const outcome = store.saveMessage(inbound('m1', CHAT, 1400), true);
      expect(outcome.reopened).toBe(true);
      const after = store.getChat(CHAT);
      expect(after?.conversationStatus).toBe('open');
      expect(after?.reopenedAt).toBe(1400);
      expect(after?.reopenCount).toBe(2);

      // Inbound on an open chat does not count as a reopen.
      const again = store.saveMessage(inbound('m2', CHAT, 1500), true);
      expect(again.reopened).toBe(false);
      expect(store.getChat(CHAT)?.reopenCount).toBe(2);
    } finally {
      store.closeForTesting();
    }
  });

  it('stores history without changing the lifecycle and tracks a live human-mode turn without creating a job', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT, { agentMode: 'human' }));
      store.setConversationStatus(CHAT, 'resolved', 'owner', 1000);
      const history = store.saveInboundMessageWithJob(inbound('history', CHAT, 2000), { createJob: false });
      expect(history.message?.id).toBe('history');
      expect(history.reopened).toBe(false);
      expect(store.getChat(CHAT)?.firstInboundAt).toBeUndefined();
      const live = store.saveInboundMessageWithJob(inbound('live', CHAT, 3000), { createJob: false, trackLifecycle: true });
      expect(live.created).toBe(false);
      expect(live.reopened).toBe(true);
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(3000);
      expect(store.getChat(CHAT)?.agentMode).toBe('human');
      const earlier = store.saveInboundMessageWithJob(inbound('earlier', CHAT, 2500), { createJob: false, trackLifecycle: true });
      expect(earlier.firstInboundClaimed).toBe(false);
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(3000);
      expect(store.listLifecycleEvents(CHAT).find(event => event.kind === 'first_inbound')?.createdAt).toBe(3000);
      store.setConversationStatus(CHAT, 'resolved', 'owner', 5000);
      const delayed = store.saveInboundMessageWithJob(inbound('delayed', CHAT, 4000), { createJob: false, trackLifecycle: true });
      expect(delayed.reopened).toBe(false);
      expect(store.getChat(CHAT)?.conversationStatus).toBe('resolved');
    } finally {
      store.closeForTesting();
    }
  });

  it('claims the first observed inbound once and ignores history and outbound', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const first = store.saveMessage(inbound('m1', CHAT, 5000), true);
      expect(first.firstInboundClaimed).toBe(true);
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(5000);

      const second = store.saveMessage(inbound('m2', CHAT, 6000), true);
      expect(second.firstInboundClaimed).toBe(false);
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(5000);

      // Out-of-order history is stored without rewriting the claim.
      store.saveMessage(inbound('m0', CHAT, 4000));
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(5000);

      store.saveMessage(outbound('o1', CHAT2, 7000));
      expect(store.getChat(CHAT2)?.firstInboundAt).toBeUndefined();
    } finally {
      store.closeForTesting();
    }
  });

  it('claims first response atomically by kind and tracks first human response separately', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveMessage(inbound('m1', CHAT, 1000), true);

      // A response timestamped before the first inbound cannot claim.
      expect(store.recordFirstResponse(CHAT, 500, 'agent').firstResponse).toBe(false);

      const agent = store.recordFirstResponse(CHAT, 3000, 'agent');
      expect(agent.firstResponse).toBe(true);
      expect(agent.firstHumanResponse).toBe(false);
      expect(store.getChat(CHAT)?.firstResponseAt).toBe(3000);
      expect(store.getChat(CHAT)?.firstResponseKind).toBe('agent');
      expect(store.getChat(CHAT)?.firstHumanResponseAt).toBeUndefined();

      // Later responses never overwrite the first-response claim.
      expect(store.recordFirstResponse(CHAT, 4000, 'agent').firstResponse).toBe(false);
      expect(store.getChat(CHAT)?.firstResponseAt).toBe(3000);

      const human = store.recordFirstResponse(CHAT, 9000, 'human');
      expect(human.firstHumanResponse).toBe(true);
      expect(store.getChat(CHAT)?.firstHumanResponseAt).toBe(9000);
      expect(store.getChat(CHAT)?.firstResponseAt).toBe(3000);
    } finally {
      store.closeForTesting();
    }
  });

  it('aggregates lifecycle counts and first-response durations', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveMessage(inbound('a1', CHAT, 1000), true);
      store.recordFirstResponse(CHAT, 3000, 'human'); // 2000ms
      store.saveMessage(inbound('b1', CHAT2, 1000), true);
      store.recordFirstResponse(CHAT2, 5000, 'agent'); // 4000ms
      store.saveChat(chat('201000000003@s.whatsapp.net'));
      store.saveMessage(inbound('c1', '201000000003@s.whatsapp.net', 2000), true); // awaiting response

      store.setConversationStatus(CHAT, 'resolved', 'owner', 6000);
      store.saveMessage(inbound('a2', CHAT, 7000), true); // reopen
      store.assignConversation(CHAT2, 'owner', 'owner', 8000);
      store.setConversationStatus('201000000003@s.whatsapp.net', 'pending', 'owner', 8100);

      const metrics = store.getConversationMetrics();
      expect(metrics.totalChats).toBe(3);
      expect(metrics.statusCounts).toEqual({ open: 2, pending: 1, resolved: 0 });
      expect(metrics.needsAttention).toBe(3);
      expect(metrics.unassignedNeedsAttention).toBe(2);
      expect(metrics.totalReopens).toBe(1);
      expect(metrics.reopenedConversations).toBe(1);
      expect(metrics.awaitingFirstResponse).toBe(1);
      expect(metrics.firstResponse.count).toBe(2);
      expect(metrics.firstResponse.averageMs).toBe(3000);
      expect(metrics.firstResponse.medianMs).toBe(3000);
      expect(metrics.firstHumanResponse.count).toBe(1);
      expect(metrics.firstHumanResponse.averageMs).toBe(2000);
    } finally {
      store.closeForTesting();
    }
  });

  it('filters chats by status, assignee, unassigned and needs-attention', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveChat(chat(CHAT));
      store.saveChat(chat(CHAT2));
      store.saveChat(chat('201000000003@s.whatsapp.net'));
      store.setConversationStatus(CHAT2, 'resolved', 'owner', 100);
      store.setConversationStatus('201000000003@s.whatsapp.net', 'pending', 'owner', 100);
      store.assignConversation(CHAT, 'owner', 'owner', 100);

      expect(store.listChats({ status: 'resolved' }).map((c) => c.id)).toEqual([CHAT2]);
      expect(store.listChats({ assignee: 'owner' }).map((c) => c.id)).toEqual([CHAT]);
      expect(store.listChats({ unassigned: true }).map((c) => c.id).toSorted()).toEqual(
        [CHAT2, '201000000003@s.whatsapp.net'].toSorted(),
      );
      expect(store.listChats({ needsAttention: true }).map((c) => c.id).toSorted()).toEqual(
        [CHAT, '201000000003@s.whatsapp.net'].toSorted(),
      );
      expect(store.listChats({ needsAttention: true, unassigned: true }).map((c) => c.id)).toEqual([
        '201000000003@s.whatsapp.net',
      ]);
      expect(store.listChats().length).toBe(3);
    } finally {
      store.closeForTesting();
    }
  });

  it('keeps lifecycle intact while a reply is pending and removes bulk audit rows after it settles', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const inboundResult = store.saveInboundMessageWithJob(inbound('pending', CHAT, 1000), { createJob: true, trackLifecycle: true });
      const job = inboundResult.job;
      if (!job) throw new Error('Expected a pending inbound job');
      expect(() => store.clearChatMessages(CHAT)).toThrow(ConversationWorkPendingError);
      const ledger = store.getInboundJobLedger();
      ledger.claim(job.id, 'worker');
      expect(() => store.clearAllChats()).toThrow(ConversationWorkPendingError);
      expect(store.getMessage(CHAT, 'pending')?.id).toBe('pending');
      expect(store.getChat(CHAT)?.firstInboundAt).toBe(1000);
      ledger.complete(job.id);
      expect(store.clearAllChats()).toEqual({ deletedChats: 1, deletedMessages: 1 });
      expect(store.listLifecycleEvents(CHAT)).toHaveLength(0);
    } finally {
      store.closeForTesting();
    }
  });

  it('merges lifecycle state when a LID chat folds into the number chat', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const lid = '123456789012345@lid';
      store.saveMessage(inbound('l1', lid, 1000), true);
      store.recordFirstResponse(lid, 2000, 'agent');
      store.setConversationStatus(lid, 'resolved', 'owner', 3000);
      store.saveMessage(inbound('n1', CHAT, 1500), true);

      expect(store.mergeChat(lid, CHAT)).toBe(true);
      const merged = store.getChat(CHAT);
      // The number chat is open (needs attention), so the merged thread stays open.
      expect(merged?.conversationStatus).toBe('open');
      expect(merged?.firstInboundAt).toBe(1000);
      expect(merged?.firstResponseAt).toBe(2000);
      expect(merged?.firstResponseKind).toBe('agent');
    } finally {
      store.closeForTesting();
    }
  });

  it('resets lifecycle measurement when chat messages are cleared, keeping mode and assignee', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.saveMessage(inbound('m1', CHAT, 1000), true);
      store.recordFirstResponse(CHAT, 2000, 'human');
      store.assignConversation(CHAT, 'owner', 'owner', 2100);
      store.setConversationStatus(CHAT, 'resolved', 'owner', 2200);

      expect(store.clearChatMessages(CHAT)).toBe(true);
      const after = store.getChat(CHAT);
      expect(after?.conversationStatus).toBe('open');
      expect(after?.assignee).toBe('owner');
      expect(after?.firstInboundAt).toBeUndefined();
      expect(after?.firstResponseAt).toBeUndefined();
      expect(after?.reopenCount).toBe(0);
      expect(store.listLifecycleEvents(CHAT)).toEqual([]);
    } finally {
      store.closeForTesting();
    }
  });
});

describe('conversation delivery metrics', () => {
  const request: SendIntentInput = {
    actionKind: 'text', chatId: CHAT, sourceKind: 'ui', sourceId: 'owner-reply',
    sourceRevision: 1, text: 'Reply', policyRevision: 1,
  };

  it('waits for a confirmed receipt, ignoring accepted and failed sends', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      memory.saveInboundMessageWithJob(inbound('m1', CHAT, 1000), { createJob: false, trackLifecycle: true });
      let counter = 0;
      const service = new SendIntentService({ memoryStore: memory, sendText: async () => ({ messageId: `native-${++counter}` }) });
      expect((await service.sendText(request)).intent.state).toBe('accepted');
      expect(memory.getChat(CHAT)?.firstResponseAt).toBeUndefined();
      service.deliveryFailed(CHAT, 'native-1');
      expect(memory.getChat(CHAT)?.firstResponseAt).toBeUndefined();
      const next = await service.sendText({ ...request, sourceId: 'owner-next', text: 'A new reply' });
      if (!next.message) throw new Error("Expected the accepted message to be stored");
      expect(next.intent.state).toBe('accepted');
      service.receipt(CHAT, 'native-2', 'sent');
      expect(memory.getChat(CHAT)?.firstResponseAt).toBeUndefined();
      service.receipt(CHAT, 'native-2', 'delivered');
      service.receipt(CHAT, 'native-2', 'read');
      expect(memory.getChat(CHAT)?.firstResponseAt).toBe(next.message.timestamp);
      expect(memory.getChat(CHAT)?.firstHumanResponseAt).toBe(next.message.timestamp);
      expect(memory.listLifecycleEvents(CHAT).filter(event => event.kind === 'first_response')).toHaveLength(1);
    } finally {
      memory.close();
    }
  });

  it('counts a buffered read receipt when the local message arrives', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    try {
      memory.saveInboundMessageWithJob(inbound('m1', CHAT, 1000), { createJob: false, trackLifecycle: true });
      const service = new SendIntentService({ memoryStore: memory, sendText: async () => {
        memory.updateMessageStatus(CHAT, 'native-early', 'read');
        return { messageId: 'native-early' };
      } });
      const result = await service.sendText({ ...request, sourceKind: 'autopilot' });
      if (!result.message) throw new Error("Expected the read message to be stored");
      expect(result.intent.state).toBe('read');
      expect(memory.getChat(CHAT)?.firstResponseAt).toBe(result.message.timestamp);
      expect(memory.getChat(CHAT)?.firstResponseKind).toBe('agent');
      expect(memory.getChat(CHAT)?.firstHumanResponseAt).toBeUndefined();
    } finally {
      memory.close();
    }
  });
});
