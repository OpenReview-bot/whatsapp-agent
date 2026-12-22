import { Database } from 'bun:sqlite';
import { InboundJobLedger } from '../src/domain/inbound-job-ledger';
import { BroadcastStore } from '../src/domain/broadcast-store';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { MetaCloudNotSentError, MetaCloudTransportError } from '../src/transport/meta-cloud-api';
import { explainMetaError } from '../src/transport/meta-error';
import type { SendIntentInput } from '../src/domain/send-ledger';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const input = (overrides: Partial<SendIntentInput> = {}): SendIntentInput => ({
  sourceKind: 'ui',
  sourceId: 'mutation-123',
  sourceRevision: 1,
  actionKind: 'text',
  chatId: '201111111111@s.whatsapp.net',
  text: 'Hello',
  policyRevision: 1,
  ...overrides
});

describe('S01 reliable send ledger', () => {
  it('reuses one durable intent and one send across duplicate requests', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: `native-${++calls}` })
    });
    const first = await service.sendText(input());
    const second = await service.sendText(input());
    expect(first.intent.id).toBe(second.intent.id);
    expect(first.intent.state).toBe('accepted');
    expect(second.intent.state).toBe('accepted');
    expect(calls).toBe(1);
    expect(memory.getSendLedger().getAttempts(first.intent.id)).toHaveLength(1);
    expect(memory.getSendLedger().getEvents(first.intent.id).map((e) => e.toState)).toEqual([
      'queued', 'attempting', 'accepted'
    ]);
  });

  it('rejects a changed payload on an existing source revision', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'native-a' })
    });
    await service.sendText(input());
    expect(service.sendText(input({ text: 'Different' }))).rejects.toThrow(/conflict/i);
  });

  it('never calls the transport when persistence fails', async () => {
    const memory = makeStore();
    let networkCalls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { networkCalls++; return { messageId: 'unsafe' }; }
    });
    const ledger = memory.getSendLedger();
    ledger.closeForTesting();
    expect(service.sendText(input())).rejects.toThrow();
    expect(networkCalls).toBe(0);
  });

  it('does not automatically repeat a send with an uncertain outcome', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { calls++; throw new Error('network result unknown'); }
    });
    const first = await service.sendText(input());
    expect(first.intent.state).toBe('uncertain');
    const second = await service.sendText(input());
    expect(second.intent.state).toBe('uncertain');
    expect(calls).toBe(1);
    expect(memory.getSendLedger().getAttempts(first.intent.id)[0]?.outcome).toBe('uncertain');
  });

  it('recovers interrupted attempts as uncertain without retrying', () => {
    const memory = makeStore();
    const ledger = memory.getSendLedger();
    const queued = ledger.createIntent(input());
    const claimed = ledger.claim(queued.id, 'worker-1', 10);
    expect(claimed).toBeDefined();
    expect(ledger.recoverInterrupted(30_100)).toBe(1);
    expect(ledger.getIntent(queued.id)?.state).toBe('uncertain');
  });

  it('retries known pre-network failures within a bounded cap', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('offline'), { code: 'WHATSAPP_NOT_CONNECTED' });
        return { messageId: 'native-after-retry' };
      },
      retryBaseMs: 1,
      maxAttempts: 2
    });
    const first = await service.sendText(input());
    expect(first.intent.state).toBe('queued');
    const second = await service.dispatch(first.intent.id, Date.now() + 1000);
    expect(second.intent.state).toBe('accepted');
    expect(calls).toBe(2);
  });

  it('retries a Meta voice note whose upload failed, because no message was sent (#259)', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      prepareVoice: async () => Buffer.from('OggS'),
      sendVoice: async () => {
        calls++;
        if (calls === 1) throw new MetaCloudNotSentError('Meta media upload returned HTTP 500');
        return { messageId: 'wamid.VOICEAFTERRETRY' };
      },
      retryBaseMs: 1,
      maxAttempts: 2
    });
    const first = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'voice-1' }));
    expect(first.intent.state).toBe('queued');
    const second = await service.dispatch(first.intent.id, Date.now() + 1000);
    expect(second.intent.state).toBe('accepted');
    expect(calls).toBe(2);
  });

  it('keeps an ambiguous Meta failure after the message call as uncertain (#259)', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      prepareVoice: async () => Buffer.from('OggS'),
      sendVoice: async () => { throw new MetaCloudTransportError(); },
      retryBaseMs: 1,
      maxAttempts: 3
    });
    const result = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'voice-2' }));
    expect(result.intent.state).toBe('uncertain');
  });

  it('fails fast instead of holding uncertain when Meta provably rejected the send (#413)', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => {
        calls++;
        throw new MetaCloudTransportError('rejected', explainMetaError({ httpStatus: 400, code: 190, subcode: 463, fbtraceId: 'Trace1' }));
      },
      retryBaseMs: 1, maxAttempts: 3
    });
    const result = await service.sendText(input({ sourceId: 'meta-rejected-190' }));
    expect(result.intent.state).toBe('failed');
    expect(calls).toBe(1);
    const attempts = memory.getSendLedger().getAttempts(result.intent.id);
    expect(attempts[0]?.outcome).toBe('pre_send_failed');
    expect(attempts[0]?.failureCode).toBe('meta_fix_config_190');
  });

  it('queues a bounded retry when Meta rejected with a retryable error (#413)', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => {
        calls++;
        if (calls === 1) throw new MetaCloudTransportError('throttled', explainMetaError({ httpStatus: 400, code: 130429 }));
        return { messageId: 'native-after-retry' };
      },
      retryBaseMs: 1, maxAttempts: 3
    });
    const first = await service.sendText(input({ sourceId: 'meta-retryable' }));
    expect(first.intent.state).toBe('queued');
    const second = await service.dispatch(first.intent.id, Date.now() + 60_000);
    expect(second.intent.state).toBe('accepted');
    expect(calls).toBe(2);
  });

  it('stops retrying a voice upload Meta rejected for a permanent reason (#413)', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'unused' }),
      prepareVoice: async () => Buffer.from('OggS'),
      sendVoice: async () => { throw new MetaCloudNotSentError('upload rejected', explainMetaError({ httpStatus: 400, code: 190 })); },
      retryBaseMs: 1, maxAttempts: 3
    });
    const result = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'voice-permanent' }));
    expect(result.intent.state).toBe('failed');
  });

  it('advances receipts monotonically and only for correlated native IDs', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => ({ messageId: 'native-1' })
    });
    const result = await service.sendText(input());
    const ledger = memory.getSendLedger();
    expect(ledger.advanceReceipt(input().chatId, 'native-1', 'read')?.state).toBe('read');
    expect(ledger.advanceReceipt(input().chatId, 'native-1', 'delivered')).toBeUndefined();
    expect(ledger.advanceReceipt(input().chatId, 'wrong-native', 'read')).toBeUndefined();
    expect(ledger.getIntent(result.intent.id)?.state).toBe('read');
  });

  it('claims a draft once and creates exactly one intent in the same transaction', () => {
    const memory = makeStore();
    memory.saveDraft({
      id: 'draft-1', chatId: input().chatId, incomingMessageId: 'inbound-1',
      incomingText: 'What?', proposedReply: 'Answer', reasoning: 'Test',
      confidence: 0.9, status: 'pending', createdAt: Date.now()
    });
    const ledger = memory.getSendLedger();
    const first = ledger.approveDraft('draft-1', 'Edited answer', 3);
    const second = ledger.approveDraft('draft-1', 'Edited answer', 3);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    if (!first.intent || !second.intent) throw new Error('Expected intents');
    expect(second.intent.id).toBe(first.intent.id);
    expect(memory.getDraft('draft-1')?.status).toBe('approved');
    expect(ledger.getAttempts(first.intent.id)).toHaveLength(0);
  });
});

function makeApi(memory: MemoryStore, sender: (chatId: string, text: string) => Promise<{ messageId: string }>) {
  const whatsappClient = new WhatsAppSocketClient();
  whatsappClient.sendMessage = sender;
  whatsappClient.canonicalizeJid = async (chatId) => chatId;
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub({
    generateContent: async () => { throw new Error('Gemini should not run during a send'); }
  }), memory);
  return createApiServer({
    memoryStore: memory,
    whatsappClient,
    moderatorAgent,
    sse: new SSEBroadcaster()
  });
}

describe('S01 HTTP send paths', () => {

  it('one UI mutation ID creates one send and a conflict is rejected', async () => {
    const memory = makeStore();
    let calls = 0;
    const app = makeApi(memory, async () => ({ messageId: `native-${++calls}` }));
    const request = (text: string) => app.request(
      `/api/chats/${encodeURIComponent(input().chatId)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, clientMutationId: 'ui-1' })
      }
    );
    const first = await request('Hello');
    const second = await request('Hello');
    const conflict = await request('Changed');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(conflict.status).toBe(409);
    expect(calls).toBe(1);
    expect((await second.json()).intentId).toBe((await first.json()).intentId);
  });

  it('parallel draft approvals create one intent and one network send', async () => {
    const memory = makeStore();
    memory.saveDraft({
      id: 'draft-parallel', chatId: input().chatId, incomingMessageId: 'inbound-1',
      incomingText: 'Question', proposedReply: 'Answer', reasoning: 'Review',
      confidence: 0.9, status: 'pending', createdAt: Date.now()
    });
    let calls = 0;
    const app = makeApi(memory, async () => {
      calls++;
      await Promise.resolve();
      return { messageId: 'native-approval' };
    });
    const request = () => app.request('/api/drafts/draft-parallel/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ editedText: 'Approved answer' })
    });
    const responses = await Promise.all([request(), request()]);
    expect(calls).toBe(1);
    expect(responses.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([200, 202]);
    const payloads = await Promise.all(responses.map((r) => r.json()));
    expect(payloads.filter((p) => p.alreadyProcessed)).toHaveLength(1);
    expect(payloads[0].intentId).toBe(payloads[1].intentId);
  });
});

describe('S01 receipt correlation and deliberate retries', () => {
  it('catches up an early read receipt when the accepted message is persisted', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (chatId) => {
        memory.updateMessageStatus(chatId, 'early-native', 'read');
        return { messageId: 'early-native' };
      }
    });
    const result = await service.sendText(input());
    expect(result.message?.status).toBe('read');
    expect(result.intent.state).toBe('read');
  });

  it('does not repeat accepted parts when a later split bubble becomes uncertain', async () => {
    const memory = makeStore();
    memory.setChatMode(input().chatId, 'autopilot');
    const sends: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_chatId, text) => {
        sends.push(text);
        if (text === 'second') throw new Error('ambiguous');
        return { messageId: 'first-native' };
      }
    });
    const firstPart = input({ sourceKind: 'autopilot', sourceId: 'turn:part-1-of-2', text: 'first' });
    const secondPart = input({ sourceKind: 'autopilot', sourceId: 'turn:part-2-of-2', text: 'second' });
    expect((await service.sendText(firstPart)).intent.state).toBe('accepted');
    expect((await service.sendText(secondPart)).intent.state).toBe('uncertain');
    await service.sendText(firstPart);
    await service.sendText(secondPart);
    expect(sends).toEqual(['first', 'second']);
  });

  it('sends voice through the same ledger and retains its type on the message', async () => {
    const memory = makeStore();
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw new Error('text should not run'); },
      prepareVoice: async () => new Uint8Array([1, 2, 3]),
      sendVoice: async () => ({ messageId: 'voice-native' })
    });
    const result = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'voice-1' }));
    expect(result.intent.state).toBe('accepted');
    expect(result.message?.type).toBe('audio');
    expect(result.message?.transcription).toBe('Hello');
  });

  it('keeps a retry behind explicit approval and allows only one child retry', async () => {
    const memory = makeStore();
    let calls = 0;
    const app = makeApi(memory, async () => {
      calls++;
      if (calls === 1) throw new Error('unknown after transmit');
      return { messageId: 'native-retry' };
    });
    const chatId = input().chatId;
    const sent = await app.request(`/api/chats/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Review me', clientMutationId: 'first-attempt' })
    });
    expect(sent.status).toBe(202);
    const original = await sent.json();
    const listed = await app.request(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    const displayed = await listed.json();
    expect(displayed.messages[0].deliveryState).toBe('uncertain');
    expect(displayed.messages[0].sendIntentId).toBe(original.intentId);
    const retryUrl = `/api/send-intents/${original.intentId}/retry`;
    const denied = await app.request(retryUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: false })
    });
    expect(denied.status).toBe(400);
    expect(calls).toBe(1);
    const confirmed = (id: string) => app.request(retryUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, clientMutationId: id })
    });
    const [one, two] = await Promise.all([confirmed('explicit-1'), confirmed('explicit-2')]);
    expect([one.status, two.status].toSorted((a, b) => a - b)).toEqual([200, 202]);
    expect(calls).toBe(2);
    const [payloadOne, payloadTwo] = await Promise.all([one.json(), two.json()]);
    expect(payloadOne.intentId).toBe(payloadTwo.intentId);
    const finalList = await app.request(`/api/chats/${encodeURIComponent(chatId)}/messages`);
    const finalPayload: unknown = await finalList.json();
    if (!finalPayload || typeof finalPayload !== 'object' || !('messages' in finalPayload)
        || !Array.isArray(finalPayload.messages)) throw new Error('Expected a messages array');
    expect(finalPayload.messages.every((message: unknown) =>
      typeof message === 'object' && message !== null
      && (!('deliveryState' in message) || message.deliveryState !== 'uncertain'))).toBe(true);
  });
});

describe('S01 durable recovery', () => {
  for (const cancel of [true, false]) {
    it(`honors cancellation ${cancel} after a newer customer message and SQLite restart (#332)`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wa-withdraw-recovery-'));
    const dbPath = join(directory, 'messages.sqlite');
    let memory: MemoryStore | undefined;
    try {
      const chatId = input().chatId;
      const now = Date.now();
      const sends: string[] = [];
      const sender = async (_chatId: string, text: string) => {
        sends.push(text);
        return { messageId: `native-${sends.length}` };
      };
      memory = new MemoryStore({ dataDir: ':memory:', dbPath });
      memory.setChatMode(chatId, 'autopilot');
      memory.saveInboundMessageWithJob({ id: 'question', chatId, sender: chatId, text: 'question', timestamp: now - 2000, isFromMe: false, type: 'text' }, { createJob: true });
      const answeredIngress = memory.getInboundJobLedger().answeredIngress(chatId, ['question']);
      const service = new SendIntentService({ memoryStore: memory, sendText: sender });
      const batch = await service.createTextBatch(['first', 'second', 'third'].map((text, i) => input({
        sourceKind: 'autopilot', sourceId: `turn:part-${i + 1}-of-3`, text,
        replyToMessageId: i === 0 ? 'question' : undefined, answeredIngress
      })));
      const [first, second, third] = batch.map(item => item.intent);
      if (!first || !second || !third) throw new Error('Expected three bubbles');
      expect((await service.dispatch(first.id)).intent.state).toBe('accepted');
      memory.saveInboundMessageWithJob({ id: 'newer', chatId, sender: chatId, text: 'changed question', timestamp: now - 2000, isFromMe: false, type: 'text' }, { createJob: true });
      memory.close();
      memory = new MemoryStore({ dataDir: ':memory:', dbPath });
      const recovered = new SendIntentService({
        memoryStore: memory, sendText: sender, cancelOnNewMessage: () => cancel ? 'remaining_bubbles' : 'never'
      });
      await recovered.dispatchDue(Date.now() + 1000);
      expect(sends).toEqual(cancel ? ['first'] : ['first', 'second', 'third']);
      expect(memory.getSendLedger().getIntent(second.id)?.state).toBe(cancel ? 'superseded' : 'accepted');
      expect(memory.getSendLedger().getIntent(third.id)?.state).toBe(cancel ? 'superseded' : 'accepted');
      expect(memory.getSendLedger().due(Date.now() + 1000)).toHaveLength(0);
    } finally {
      memory?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  }

  it('withdraws a prepared bubble when a distinct message is admitted during pacing', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:', dataDir: ':memory:' });
    try {
      const chatId = input().chatId;
      const now = Date.now();
      const add = (id: string, timestamp: number) => memory.saveInboundMessageWithJob({
        id, chatId, sender: chatId, text: id, timestamp, isFromMe: false, type: 'text'
      }, { createJob: true });
      memory.setChatMode(chatId, 'autopilot');
      add('burst-a', now);
      add('burst-b', now - 1000);
      const answeredIngress = memory.getInboundJobLedger().answeredIngress(chatId, ['burst-a', 'burst-b']);
      const sent: string[] = [];
      const service = new SendIntentService({
        memoryStore: memory,
        sendText: async (_target, text) => { sent.push(text); return { messageId: 'first-native' }; },
        prepareText: async (intent) => {
          if (intent.batchOrdinal === 1) add('new-during-pacing', now - 1000);
        },
      });
      const batch = await service.createTextBatch(['first', 'second'].map((text, index) => input({
        sourceKind: 'autopilot', sourceId: `turn:part-${index + 1}-of-2`, text, answeredIngress,
        replyToMessageId: index === 0 ? 'burst-b' : undefined
      })));
      const [first, second] = batch.map((item) => item.intent);
      if (!first || !second) throw new Error('Expected two bubbles');
      expect((await service.dispatch(first.id)).intent.state).toBe('accepted');
      const stopped = await service.dispatch(second.id);
      expect(stopped.intent.state).toBe('superseded');
      expect(sent).toEqual(['first']);
      expect(memory.getSendLedger().recentNetworkStarts(chatId, 0).map((row) => row.intent.id)).toEqual([first.id]);
    } finally {
      memory.close();
    }
  });

  it('keeps an uncertain send and its audit history after a SQLite restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wa-send-ledger-'));
    const dbPath = join(directory, 'messages.sqlite');
    let first: MemoryStore | undefined;
    let reopened: MemoryStore | undefined;
    try {
      first = new MemoryStore({ dataDir: ':memory:', dbPath });
      let calls = 0;
      const sender = async () => {
        calls++;
        throw new Error('result unknown');
      };
      const initialService = new SendIntentService({ memoryStore: first, sendText: sender });
      const original = await initialService.sendText(input());
      expect(original.intent.state).toBe('uncertain');
      first.close();
      first = undefined;

      reopened = new MemoryStore({ dataDir: ':memory:', dbPath });
      const restored = new SendIntentService({ memoryStore: reopened, sendText: sender });
      const duplicate = await restored.sendText(input());
      expect(duplicate.intent.id).toBe(original.intent.id);
      expect(duplicate.intent.state).toBe('uncertain');
      expect(calls).toBe(1);
      expect(reopened.getSendLedger().getEvents(original.intent.id).length).toBeGreaterThanOrEqual(3);
    } finally {
      first?.close();
      reopened?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('S01 action gate', () => {
  it('blocks Auto-Pilot sends in Human or Co-Pilot chat mode before networking', async () => {
    const memory = makeStore();
    let sends = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { sends++; return { messageId: 'blocked-native' }; }
    });
    const action = input({ sourceKind: 'autopilot', sourceId: 'restricted-turn' });
    memory.setChatMode(action.chatId, 'human');
    expect(service.sendText(action)).rejects.toThrow(/chat mode/);
    memory.setChatMode(action.chatId, 'copilot');
    expect(service.sendText(action)).rejects.toThrow(/chat mode/);
    expect(sends).toBe(0);
    expect(memory.getSendLedger().getBySource(action)).toBeUndefined();
  });
});

describe('S01 proven pre-network boundaries', () => {
  it('does not mark voice synthesis as a WhatsApp network attempt', async () => {
    const memory = makeStore();
    let prepares = 0;
    let sends = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      maxAttempts: 2,
      retryBaseMs: 1,
      prepareVoice: async () => {
        prepares++;
        if (prepares === 1) throw new Error('voice preparation failed');
        return new Uint8Array([1, 2]);
      },
      sendVoice: async () => { sends++; return { messageId: 'voice-native-2' }; },
      sendText: async () => { throw new Error('text must not run'); }
    });
    const first = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'voice-preflight' }));
    expect(first.intent.state).toBe('queued');
    expect(sends).toBe(0);
    expect(memory.getSendLedger().getAttempts(first.intent.id)[0]?.networkStartedAt).toBeUndefined();
    const retry = await service.dispatch(first.intent.id, Date.now() + 1000);
    expect(retry.intent.state).toBe('accepted');
    expect(sends).toBe(1);
  });

  it('does not auto-retry ambiguous errors after the send adapter begins', async () => {
    const memory = makeStore();
    let calls = 0;
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { calls++; throw new Error('timeout'); }
    });
    const first = await service.sendText(input());
    await service.dispatchDue(Date.now() + 60_000);
    expect(first.intent.state).toBe('uncertain');
    expect(calls).toBe(1);
    expect(memory.getSendLedger().getAttempts(first.intent.id)[0]?.networkStartedAt).toBeDefined();
  });
});

describe('S01 native transport acceptance boundary', () => {
  it('treats a text send response without a native ID as ambiguous', async () => {
    const memory = makeStore();
    const client = new WhatsAppSocketClient();
    let networkCalls = 0;
    Reflect.set(client, 'sock', {
      sendPresenceUpdate: async () => {},
      sendMessage: async () => { networkCalls++; return { key: {}, message: {} }; }
    });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: (chatId, text, options) => client.sendMessage(chatId, text, options)
    });
    const directError = await client.sendMessage(input().chatId, 'raw', { simulatedDelayMs: 0 }).catch((error) => error);
    expect(directError.code).toBe('WHATSAPP_ACCEPTANCE_AMBIGUOUS');
    const result = await service.sendText(input());
    expect(result.intent.state).toBe('uncertain');
    expect(result.intent.nativeMessageId).toBeUndefined();
    await service.sendText(input());
    expect(networkCalls).toBe(2);
  });

  it('treats a voice send response without a native ID as ambiguous', async () => {
    const memory = makeStore();
    const client = new WhatsAppSocketClient();
    let networkCalls = 0;
    Reflect.set(client, 'sock', {
      sendPresenceUpdate: async () => {},
      sendMessage: async () => { networkCalls++; return { key: {}, message: {} }; }
    });
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async () => { throw new Error('text should not run'); },
      prepareVoice: async () => new Uint8Array([1, 2]),
      sendVoice: (chatId, audio, options) => client.sendVoiceNote(chatId, audio, {
        replyToMessageId: options?.replyToMessageId,
        simulatedRecordingDurationMs: 0
      })
    });
    const directError = await client.sendVoiceNote(input().chatId, new Uint8Array([1]), {
      simulatedRecordingDurationMs: 0
    }).catch((error) => error);
    expect(directError.code).toBe('WHATSAPP_ACCEPTANCE_AMBIGUOUS');
    const result = await service.sendVoice(input({ actionKind: 'voice', sourceId: 'ambiguous-voice' }));
    expect(result.intent.state).toBe('uncertain');
    expect(result.intent.nativeMessageId).toBeUndefined();
    await service.sendVoice(input({ actionKind: 'voice', sourceId: 'ambiguous-voice' }));
    expect(networkCalls).toBe(2);
  });
});

it('rejects an invalid persisted inbound payload before claiming work', () => {
  const db = new Database(':memory:');
  try {
    const ledger = new InboundJobLedger(db);
    const { job } = ledger.createJob({
      id: 'inbound-1', chatId: input().chatId, sender: input().chatId,
      text: 'Hello', timestamp: 100, isFromMe: false, type: 'text',
    });
    db.run('UPDATE inbound_jobs SET payload_json = ? WHERE id = ?', ['{"type":"unknown"}', job.id]);
    expect(() => ledger.claim(job.id, 'worker')).toThrow(/inbound job payload/i);
    expect(db.query('SELECT state FROM inbound_jobs WHERE id = ?').get(job.id)).toEqual({ state: 'pending' });
  } finally {
    db.close();
  }
});

it('rejects invalid persisted broadcast delivery states', () => {
  const db = new Database(':memory:');
  try {
    const store = new BroadcastStore(db);
    const [recipient] = store.addRecipients('campaign-1', [{
      chatId: input().chatId, contactName: 'Test Contact', personalizedText: 'Hello',
      richContent: { kind: 'text', messageGoal: 'Hello' }, status: 'queued',
    }]);
    if (!recipient) throw new Error('Expected a recipient');
    db.run('UPDATE broadcast_recipients SET status = ? WHERE id = ?', ['unknown', recipient.id]);
    expect(() => store.getRecipient(recipient.id)).toThrow(/recipient status/i);
  } finally {
    db.close();
  }
});
