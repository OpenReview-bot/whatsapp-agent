import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { parseModeratorDecision } from '../src/ai/moderator-decision';
import { MemoryStore } from '../src/domain/memory-store';
import { PollUnavailableError, SendIntentService } from '../src/domain/send-intent-service';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { runPollAutomations } from '../src/crm/inbound-automations';
import type { PollPayload } from '../src/domain/poll-message';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #497: the poll surfaces end to end — durable send through the ledger,
// owner API, MCP tools, deterministic vote automations, and the moderator
// decision contract. Every surface shares one PollStore; a vote recorded
// once is the same tally everywhere.

const stores: MemoryStore[] = [];
const makeStore = () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
};
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const chatId = '201111111111@s.whatsapp.net';
const groupId = '120207000000000001@g.us';
const poll: PollPayload = { question: 'Which size?', options: ['S', 'M', 'L'], selectableCount: 1 };

function makeDelivery(memory: MemoryStore, options: { withPollTransport?: boolean } = {}) {
  const sentPolls: Array<{ chatId: string; payload: PollPayload }> = [];
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async () => ({ messageId: 'text-1' }),
    ...(options.withPollTransport === false ? {} : {
      pollTransport: {
        send: async (targetChatId: string, payload: PollPayload) => {
          sentPolls.push({ chatId: targetChatId, payload });
          return {
            messageId: `poll-${sentPolls.length}`,
            messageSecret: new Uint8Array(32).fill(7),
            creatorJid: '201000000000@s.whatsapp.net'
          };
        }
      }
    })
  });
  return { service, sentPolls };
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordField(value: unknown, field: string): unknown {
  if (!isRecord(value)) throw new Error(`Expected a record with field ${field}`);
  return value[field];
}

function arrayField(value: unknown, field: string): unknown[] {
  const fieldValue = recordField(value, field);
  if (!Array.isArray(fieldValue)) throw new Error(`Expected an array field ${field}`);
  return fieldValue;
}

describe('#497 send pipeline', () => {
  it('sends a poll through the ledger and registers it durably with its secret', async () => {
    const memory = makeStore();
    const { service, sentPolls } = makeDelivery(memory);
    const result = await service.sendOwnerPoll({ chatId, sourceId: 'poll-send-1', payload: poll });
    expect(result.intent.state).toBe('accepted');
    expect(result.intent.nativeMessageId).toBe('poll-1');
    expect(sentPolls).toHaveLength(1);
    const results = memory.getPollStore().getResults(chatId, 'poll-1');
    expect(results?.question).toBe('Which size?');
    expect(results?.options.map((option) => option.name)).toEqual(['S', 'M', 'L']);
    // The decryption context is internal-only: the secret never rides results.
    expect(JSON.stringify(results)).not.toContain('secret');
    const context = memory.getPollStore().getPollDecryptionContext(chatId, 'poll-1');
    expect(context?.secret.length).toBe(32);
    // The message renders as a poll bubble in the thread.
    const messages = memory.getMessages(chatId, 5);
    expect(messages.at(-1)?.type).toBe('poll');
    expect(messages.at(-1)?.poll?.totalVoters).toBe(0);
  });

  it('sends group polls (the group surface WhatsApp polls exist for)', async () => {
    const memory = makeStore();
    const { service, sentPolls } = makeDelivery(memory);
    const result = await service.sendOwnerPoll({ chatId: groupId, sourceId: 'poll-group-1', payload: poll });
    expect(result.intent.state).toBe('accepted');
    expect(sentPolls[0]?.chatId).toBe(groupId);
  });

  it('refuses with a capability reason when no poll transport exists (Meta honesty)', async () => {
    const memory = makeStore();
    const { service } = makeDelivery(memory, { withPollTransport: false });
    expect(service.pollAvailable).toBe(false);
    const metaError: unknown = await service.sendOwnerPoll({ chatId, sourceId: 'poll-meta-1', payload: poll })
      .catch((error: unknown) => error);
    expect(metaError).toBeInstanceOf(PollUnavailableError);
  });

  it('is idempotent per source id: a retry never sends twice', async () => {
    const memory = makeStore();
    const { service, sentPolls } = makeDelivery(memory);
    const first = await service.sendOwnerPoll({ chatId, sourceId: 'poll-retry-1', payload: poll });
    const second = await service.sendOwnerPoll({ chatId, sourceId: 'poll-retry-1', payload: poll });
    expect(second.intent.id).toBe(first.intent.id);
    expect(sentPolls).toHaveLength(1);
  });

  it('rejects invalid poll payloads before anything is recorded', async () => {
    const memory = makeStore();
    const { service, sentPolls } = makeDelivery(memory);
    const invalidError: unknown = await service.sendOwnerPoll({
      chatId, sourceId: 'poll-bad-1', payload: { question: 'Q', options: ['only'], selectableCount: 1 }
    }).catch((error: unknown) => error);
    expect(invalidError).toBeInstanceOf(Error);
    expect(sentPolls).toHaveLength(0);
  });
});

  function setupApi(transportMode: 'baileys' | 'meta-cloud' = 'baileys') {
    const memory = makeStore();
    const { service } = makeDelivery(memory, { withPollTransport: transportMode === 'baileys' });
    const closed: unknown[] = [];
    const app = createApiServer({
      memoryStore: memory,
      dashboardToken: 'test-owner-token',
      transportMode,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
      sse: new SSEBroadcaster(),
      sendIntents: service,
      onPollClosed: (results) => { closed.push(results); }
    });
    return { app, memory, closed };
  }
describe('#497 owner API', () => {
  const auth = { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-owner-token' };

  it('sends, lists, reads and closes a poll', async () => {
    const { app, memory, closed } = setupApi();
    const send = await app.request(`/api/chats/${encodeURIComponent(chatId)}/poll`, {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'api-poll-1' },
      body: JSON.stringify({ payload: poll })
    });
    expect(send.status).toBe(200);
    const sendBody: unknown = await send.json();
    expect(recordField(sendBody, 'success')).toBe(true);
    expect(recordField(sendBody, 'pollMessageId')).toBe('poll-1');

    const list = await app.request(`/api/chats/${encodeURIComponent(chatId)}/polls`, { headers: auth });
    expect(list.status).toBe(200);
    const listBody: unknown = await list.json();
    expect(arrayField(listBody, 'polls')).toHaveLength(1);

    // A vote lands in the store (as the socket path records it) and reads back.
    memory.getPollStore().recordVote({
      chatId, pollMessageId: 'poll-1', voterJid: chatId, selectedIndexes: [1], votedAtMs: Date.now()
    });
    const read = await app.request(`/api/chats/${encodeURIComponent(chatId)}/polls/poll-1`, { headers: auth });
    const readBody: unknown = await read.json();
    const readPoll = recordField(readBody, 'poll');
    expect(recordField(readPoll, 'totalVoters')).toBe(1);
    expect(recordField(arrayField(readPoll, 'options')[1], 'votes')).toBe(1);

    const close = await app.request(`/api/chats/${encodeURIComponent(chatId)}/polls/poll-1/close`, {
      method: 'POST', headers: auth, body: '{}'
    });
    expect(close.status).toBe(200);
    expect(closed).toHaveLength(1);
    const afterClose = memory.getPollStore().recordVote({
      chatId, pollMessageId: 'poll-1', voterJid: '201222222222@s.whatsapp.net', selectedIndexes: [0], votedAtMs: Date.now()
    });
    expect(afterClose.status).toBe('closed');
  });

  it('refuses poll sends on Meta with a capability reason', async () => {
    const { app } = setupApi('meta-cloud');
    const send = await app.request(`/api/chats/${encodeURIComponent(chatId)}/poll`, {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'api-poll-meta' },
      body: JSON.stringify({ payload: poll })
    });
    expect(send.status).toBe(503);
    const body: unknown = await send.json();
    expect(recordField(body, 'code')).toBe('poll_transport_unavailable');
  });

  it('validates the payload with field errors', async () => {
    const { app } = setupApi();
    const send = await app.request(`/api/chats/${encodeURIComponent(chatId)}/poll`, {
      method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'api-poll-bad' },
      body: JSON.stringify({ payload: { question: 'Q', options: ['a', 'A'] } })
    });
    expect(send.status).toBe(400);
  });
});

  async function connectMcp(server: ReturnType<typeof createWhatsAppMcpServer>): Promise<Client> {
    const client = new Client({ name: 'mcp-test-497', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
    const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
    const item = response.content[0];
    if (item?.type !== 'text') throw new Error('Expected MCP text content');
    return item.text;
  }
  function setupMcp(readOnly = false) {
    const memory = makeStore();
    const { service } = makeDelivery(memory);
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory),
      sendIntents: service,
      readOnly
    });
    return { server, memory };
  }

describe('#497 MCP tools', () => {
  it('sends a poll, reads results, and closes it', async () => {
    const { server, memory } = setupMcp();
    const client = await connectMcp(server);
    const sent: unknown = JSON.parse(await callTool(client, 'whatsapp_send_poll', {
      chatId, poll, mutationId: 'mcp-poll-1'
    }));
    expect(recordField(sent, 'state')).toBe('accepted');
    expect(recordField(sent, 'pollMessageId')).toBe('poll-1');
    memory.getPollStore().recordVote({
      chatId, pollMessageId: 'poll-1', voterJid: chatId, selectedIndexes: [2], votedAtMs: Date.now()
    });
    const results: unknown = JSON.parse(await callTool(client, 'whatsapp_get_poll_results', {
      chatId, pollMessageId: 'poll-1'
    }));
    expect(recordField(results, 'totalVoters')).toBe(1);
    expect(recordField(arrayField(results, 'options')[2], 'votes')).toBe(1);
    const closed: unknown = JSON.parse(await callTool(client, 'whatsapp_close_poll', {
      chatId, pollMessageId: 'poll-1'
    }));
    expect(recordField(recordField(closed, 'poll'), 'state')).toBe('closed');
    expect(recordField(closed, 'alreadyClosed')).toBe(false);
    await client.close();
  });

  it('keeps poll results readable in read-only mode but blocks sends', async () => {
    const { server, memory } = setupMcp(true);
    memory.getPollStore().registerPoll({
      chatId, pollMessageId: 'poll-ro', creatorJid: chatId, payload: poll, source: 'outbound', createdAt: Date.now()
    });
    const client = await connectMcp(server);
    const results: unknown = JSON.parse(await callTool(client, 'whatsapp_get_poll_results', {
      chatId, pollMessageId: 'poll-ro'
    }));
    expect(recordField(results, 'question')).toBe('Which size?');
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).not.toContain('whatsapp_send_poll');
    await client.close();
  });
});

describe('#497 deterministic vote automations', () => {
  it('fires once when an option crosses the vote threshold', async () => {
    const memory = makeStore();
    const store = memory.getPollStore();
    store.registerPoll({ chatId, pollMessageId: 'poll-auto', creatorJid: chatId, payload: poll, source: 'outbound', createdAt: 1000 });
    memory.getCrmStore().createAutomation({
      name: 'size winner', priority: 1,
      trigger: { type: 'poll_vote', optionIndexes: [1], minVotes: 2 },
      actions: [{ type: 'send_text', text: 'M is winning with {{poll.votes}} votes' }],
      enabled: true
    });
    const sentTexts: string[] = [];
    const deps = {
      sendText: async (_chatId: string, text: string) => { sentTexts.push(text); },
      sendPoll: async () => {}
    };
    const vote = (voter: string, at: number) => {
      const outcome = store.recordVote({ chatId, pollMessageId: 'poll-auto', voterJid: voter, selectedIndexes: [1], votedAtMs: at });
      return runPollAutomations({
        crmStore: memory.getCrmStore(), memoryStore: memory, chatId,
        event: 'poll_vote', pollSelection: outcome,
        pollResults: store.getResults(chatId, 'poll-auto'), ...deps
      });
    };
    await vote('201000000001@s.whatsapp.net', 2000);
    expect(sentTexts).toHaveLength(0); // below threshold
    await vote('201000000002@s.whatsapp.net', 3000);
    expect(sentTexts).toEqual(['M is winning with 2 votes']); // crossing fires
    await vote('201000000003@s.whatsapp.net', 4000);
    expect(sentTexts).toHaveLength(1); // past threshold: no re-fire
  });

  it('fires poll_closed with the winner filter and interpolated tallies', async () => {
    const memory = makeStore();
    const store = memory.getPollStore();
    store.registerPoll({ chatId, pollMessageId: 'poll-close', creatorJid: chatId, payload: poll, source: 'outbound', createdAt: 1000 });
    store.recordVote({ chatId, pollMessageId: 'poll-close', voterJid: '201000000001@s.whatsapp.net', selectedIndexes: [0], votedAtMs: 2000 });
    memory.getCrmStore().createAutomation({
      name: 'announce winner', priority: 1,
      trigger: { type: 'poll_closed', optionIndexes: [0] },
      actions: [{ type: 'send_text', text: 'Winner: {{poll.winner}} ({{poll.totalVoters}} voters)' }],
      enabled: true
    });
    const sentTexts: string[] = [];
    const closed = store.closePoll(chatId, 'poll-close', 5000, 'owner');
    if (!closed) throw new Error('Expected the poll to close');
    await runPollAutomations({
      crmStore: memory.getCrmStore(), memoryStore: memory, chatId,
      event: 'poll_closed', pollResults: closed,
      sendText: async (_chatId: string, text: string) => { sentTexts.push(text); },
      sendPoll: async () => {}
    });
    expect(sentTexts).toEqual(['Winner: S (1 voters)']);
  });
});

describe('#497 moderator decision contract', () => {
  it('carries a valid poll and rejects an invalid one fail-closed', () => {
    const ok = parseModeratorDecision(JSON.stringify({
      action: 'reply', replyText: 'Which size?', confidence: 0.9, poll
    }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.poll?.options).toEqual(['S', 'M', 'L']);
    const bad = parseModeratorDecision(JSON.stringify({
      action: 'reply', replyText: 'Which size?', confidence: 0.9,
      poll: { question: 'Which size?', options: ['only-one'] }
    }));
    expect(bad.ok).toBe(false);
  });
});
