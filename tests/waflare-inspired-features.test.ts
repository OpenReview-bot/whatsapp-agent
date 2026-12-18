import { describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { AiUsageLedger } from '../src/ai/usage-ledger';
import {
  canSendFreeformMessage,
  extractCtwaAttribution,
  getReplyWindowStatus,
  isOptOutMessage,
  META_SERVICE_WINDOW_MS,
} from '../src/crm/compliance-guard';
import { MemoryStore } from '../src/domain/memory-store';
import { validateReadOnlySql } from '../src/domain/sql-guardrail';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { auditKeyTransparency, parseKeyTransparencyRoot } from '../src/security/key-transparency';
import { AiTrafficRadar, classifyAiTraffic } from '../src/server/ai-traffic-radar';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const failingFetch: typeof fetch = async () => {
  throw new Error('network unreachable');
};

async function readJsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

function createTestStore(): MemoryStore {
  return new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
}

function createTestModerator(store: MemoryStore): ModeratorAgent {
  return new ModeratorAgent(
    llmProviderFromGeminiStub({
      generateContent: async () => {
        throw new Error('Unexpected Gemini call in test');
      },
    }),
    store,
  );
}

describe('Waflare-inspired clean-room capabilities', () => {
  test('Key Transparency auditor parses roots, supports live fetch, and falls back safely', async () => {
    const validHex = 'a'.repeat(64);
    expect(parseKeyTransparencyRoot(`458298/${validHex}`)).toEqual({
      epoch: 458298,
      rootHashHex: validHex,
      validFormat: true,
    });
    expect(parseKeyTransparencyRoot('invalid-root').validFormat).toBe(false);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          name: 'whatsapp.key-transparency.v1',
          status: 'Online',
          root: `999001/${validHex}`,
          last_verified_epoch: 999001,
          signature_version: 1,
          ciphersuite: 1,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const liveReport = await auditKeyTransparency({ fetchImpl: mockFetch });
    expect(liveReport.sourceMode).toBe('live_plexi');
    expect(liveReport.epoch).toBe(999001);
    expect(liveReport.validFormat).toBe(true);
    expect(liveReport.warnings).toHaveLength(0);

    const fallbackReport = await auditKeyTransparency({ fetchImpl: failingFetch, allowFallback: true });
    expect(fallbackReport.sourceMode).toBe('snapshot_fallback');
    expect(fallbackReport.validFormat).toBe(true);
    expect(fallbackReport.warnings.length).toBeGreaterThan(0);

    let thrownMessage = '';
    try {
      await auditKeyTransparency({ fetchImpl: failingFetch, allowFallback: false });
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain('network unreachable');
  });

  test('CRM compliance guard enforces 24h Meta window, multilingual STOP opt-out, and CTWA attribution', () => {
    const now = 1_700_000_000_000;
    const within = getReplyWindowStatus(now - 60_000, now);
    expect(within.within24h).toBe(true);
    expect(within.requiresHsmTemplate).toBe(false);

    const expired = getReplyWindowStatus(now - META_SERVICE_WINDOW_MS - 1000, now);
    expect(expired.within24h).toBe(false);
    expect(expired.requiresHsmTemplate).toBe(true);

    expect(isOptOutMessage('STOP!')).toBe(true);
    expect(isOptOutMessage('توقف')).toBe(true);
    expect(isOptOutMessage('berhenti')).toBe(true);
    expect(isOptOutMessage('Please do not stop sending my order updates')).toBe(false);

    const optedOutCheck = canSendFreeformMessage({
      lastInboundAtMs: now - 1000,
      optedOut: true,
      now,
    });
    expect(optedOutCheck.allowed).toBe(false);

    const allowedCheck = canSendFreeformMessage({
      lastInboundAtMs: now - 1000,
      optedOut: false,
      now,
    });
    expect(allowedCheck.allowed).toBe(true);

    const ctwa = extractCtwaAttribution({
      source_url: 'https://fb.me/ad123',
      source_id: 'ad_987',
      source_type: 'ad',
      headline: 'Spring Offer',
      ctwa_clid: 'clid_xyz',
    });
    expect(ctwa).toEqual({
      sourceUrl: 'https://fb.me/ad123',
      sourceId: 'ad_987',
      sourceType: 'ad',
      headline: 'Spring Offer',
      body: undefined,
      mediaType: undefined,
      ctwaClid: 'clid_xyz',
    });
    expect(extractCtwaAttribution(null)).toBeNull();
  });

  test('AI usage ledger tracks micro-USD costs, enforces budget caps, and bounds memory', () => {
    const ledger = new AiUsageLedger(10);
    const rec = ledger.record({
      accountId: 'chat_1',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });
    expect(rec.costMicroUsd).toBe(750_000);
    expect(ledger.canAfford('chat_1', 1_000_000)).toBe(true);
    expect(ledger.canAfford('chat_1', 750_000)).toBe(false);

    const summary = ledger.summary('chat_1');
    expect(summary.totalRequests).toBe(1);
    expect(summary.totalUsd).toBe('0.750000');

    for (let i = 0; i < 15; i += 1) {
      ledger.record({
        accountId: 'chat_2',
        provider: 'rules',
        model: 'rules-v1',
        promptTokens: 100,
        completionTokens: 50,
      });
    }
    expect(ledger.listRecent(50).length).toBe(10);
  });

  test('SQL guardrail blocks mutations/comments/unlisted tables and runs safe SELECT on MemoryStore', () => {
    expect(validateReadOnlySql('SELECT id FROM chats').valid).toBe(true);
    expect(validateReadOnlySql('DELETE FROM chats').valid).toBe(false);
    expect(validateReadOnlySql('SELECT id FROM chats; DROP TABLE chats').valid).toBe(false);
    expect(validateReadOnlySql('SELECT id FROM chats -- comment').valid).toBe(false);
    expect(validateReadOnlySql('PRAGMA table_info(chats)').valid).toBe(false);
    expect(validateReadOnlySql('SELECT * FROM secrets', new Set(['chats'])).valid).toBe(false);

    const store = createTestStore();
    try {
      store.addMessage({
        id: 'm1',
        chatId: '201000000001@s.whatsapp.net',
        sender: '201000000001@s.whatsapp.net',
        senderName: 'Alice',
        text: 'Hello',
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      });
      const res = store.queryReadOnly('SELECT id, name FROM chats');
      expect(res.valid).toBe(true);
      expect(res.rows.length).toBe(1);
      expect(res.rows[0]?.id).toBe('201000000001@s.whatsapp.net');

      const blocked = store.queryReadOnly('DROP TABLE chats');
      expect(blocked.valid).toBe(false);
    } finally {
      store.close();
    }
  });

  test('AI traffic radar classifies referrals and crawlers and exposes Hono routes', async () => {
    const referralReq = new Request('https://example.com/start', {
      headers: { referer: 'https://chatgpt.com/c/123', 'user-agent': 'Mozilla/5.0' },
    });
    expect(classifyAiTraffic(referralReq)).toMatchObject({
      kind: 'ai_referral',
      source: 'ChatGPT',
      path: '/start',
    });

    const crawlerReq = new Request('https://example.com/lp/clinics', {
      headers: { 'user-agent': 'ClaudeBot/1.0' },
    });
    expect(classifyAiTraffic(crawlerReq)).toMatchObject({
      kind: 'ai_crawler',
      source: 'ClaudeBot',
      path: '/lp/clinics',
    });

    const store = createTestStore();
    const usageLedger = new AiUsageLedger();
    usageLedger.record({
      accountId: '201000000002@s.whatsapp.net',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      promptTokens: 1000,
      completionTokens: 500,
    });
    const trafficRadar = new AiTrafficRadar();
    const app = createApiServer({
      memoryStore: store,
      moderatorAgent: createTestModerator(store),
      sse: new SSEBroadcaster(),
      usageLedger,
      trafficRadar,
    });

    try {
      store.addMessage({
        id: 'm2',
        chatId: '201000000002@s.whatsapp.net',
        sender: '201000000002@s.whatsapp.net',
        senderName: 'Bob',
        text: 'Hi',
        timestamp: Date.now() - 10_000,
        isFromMe: false,
        type: 'text',
      });

      const compRes = await app.request('/api/crm/contacts/201000000002@s.whatsapp.net/compliance');
      expect(compRes.status).toBe(200);
      const compJson = await readJsonObject(compRes);
      const compWindow = compJson.window;
      expect(typeof compWindow === 'object' && compWindow !== null && 'within24h' in compWindow ? compWindow.within24h : null).toBe(true);

      const usageRes = await app.request('/api/ai/usage');
      expect(usageRes.status).toBe(200);
      const usageJson = await readJsonObject(usageRes);
      const usageSummary = usageJson.summary;
      expect(typeof usageSummary === 'object' && usageSummary !== null && 'totalRequests' in usageSummary ? usageSummary.totalRequests : null).toBe(1);

      const inspectRes = await app.request('/api/ops/ai-traffic/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/start', referer: 'https://perplexity.ai/search' }),
      });
      expect(inspectRes.status).toBe(200);

      const trafficRes = await app.request('/api/ops/ai-traffic');
      expect(trafficRes.status).toBe(200);
      const trafficJson = await readJsonObject(trafficRes);
      const trafficSummary = trafficJson.summary;
      expect(typeof trafficSummary === 'object' && trafficSummary !== null && 'referrals' in trafficSummary ? trafficSummary.referrals : null).toBe(1);
    } finally {
      store.close();
    }
  });

  test('Read-only MCP server exposes and executes new security, compliance, usage, and SQL tools', async () => {
    const store = createTestStore();
    const usageLedger = new AiUsageLedger();
    usageLedger.record({
      accountId: 'chat_mcp',
      provider: 'gemini',
      model: 'gemini-2.0-flash',
      promptTokens: 500,
      completionTokens: 250,
    });
    store.addMessage({
      id: 'm_mcp',
      chatId: '201000000003@s.whatsapp.net',
      sender: '201000000003@s.whatsapp.net',
      senderName: 'Mona',
      text: 'Status?',
      timestamp: Date.now() - 5000,
      isFromMe: false,
        type: 'text',
    });

    const whatsappClient: Parameters<typeof createWhatsAppMcpServer>[0]['whatsappClient'] = {
      getState: () => ({ state: 'disconnected', updatedAt: 0 }),
      sendMessage: async () => ({ messageId: 'sent_1' }),
      sendReaction: async () => ({ messageId: 'reaction_1' }),
    };
    const server = createWhatsAppMcpServer({
      memoryStore: store,
      whatsappClient,
      moderatorAgent: createTestModerator(store),
      usageLedger,
      readOnly: true,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain('whatsapp_audit_key_transparency');
      expect(names).toContain('whatsapp_check_reply_window');
      expect(names).toContain('whatsapp_get_usage_summary');
      expect(names).toContain('whatsapp_query_sql_readonly');

      const winCall = await client.callTool({
        name: 'whatsapp_check_reply_window',
        arguments: { chatId: '201000000003@s.whatsapp.net' },
      });
      expect(winCall.isError).toBeFalsy();

      const usageCall = await client.callTool({
        name: 'whatsapp_get_usage_summary',
        arguments: {},
      });
      expect(usageCall.isError).toBeFalsy();

      const sqlCall = await client.callTool({
        name: 'whatsapp_query_sql_readonly',
        arguments: { sql: 'SELECT id FROM chats' },
      });
      expect(sqlCall.isError).toBeFalsy();

      const blockedSqlCall = await client.callTool({
        name: 'whatsapp_query_sql_readonly',
        arguments: { sql: 'DELETE FROM chats' },
      });
      expect(blockedSqlCall.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
      store.close();
    }
  });
});
