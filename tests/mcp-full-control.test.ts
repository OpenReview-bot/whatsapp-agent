import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'bun:test';
import { createCapabilities } from '../src/agent/capabilities-api';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/domain/sqlite-values';
import { createWhatsAppMcpServer } from '../src/mcp/server';
import { grantTrifectaApproval } from '../src/mcp/trifecta-guard';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

async function connectClient(server: ReturnType<typeof createWhatsAppMcpServer>): Promise<Client> {
  const client = new Client({ name: 'mcp-full-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const item = res.content[0];
  if (item?.type !== 'text') throw new Error(`Expected text response from ${name}`);
  const parsed: unknown = JSON.parse(item.text);
  if (!isRecord(parsed)) throw new Error(`Expected JSON object response from ${name}`);
  return parsed;
}

/** #581: gated calls are held for owner approval; grant it as the dashboard would, then retry. */
async function callJsonApproved(client: Client, memory: MemoryStore, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const first = await callJson(client, name, args);
  if (first.status !== 'approval_required') return first;
  expect(grantTrifectaApproval(memory, String(first.approvalId))).toBe(true);
  return callJson(client, name, args);
}

describe('MCP Full App Control Upgrade', () => {
  it('controls persona, policy, simulate, drafts, dossiers, learning, CRM, sales, BrandBrain, CEO settings, and workspace', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const mockModel = llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ reply: 'أهلاً بك!', confidence: 0.95, intent: 'greeting' }) }) });
    const moderator = new ModeratorAgent(mockModel, memory);
    const whatsapp = new WhatsAppSocketClient();
    const capabilities = createCapabilities(':memory:', mockModel);
    const ceoSettings = new CeoExecutiveSettingsStore(':memory:');

    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      whatsappClient: whatsapp,
      moderatorAgent: moderator,
      capabilities,
      ceoSettings,
      runtimeProfile: 'FULL',
      transportMode: 'baileys',
    });

    const client = await connectClient(server);
    try {
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      expect(names.has('whatsapp_get_persona_settings')).toBe(true);
      expect(names.has('whatsapp_update_persona_settings')).toBe(true);
      expect(names.has('whatsapp_update_sales_config')).toBe(true);
      expect(names.has('whatsapp_add_brand_source')).toBe(true);
      expect(names.has('whatsapp_update_ceo_settings')).toBe(true);
      expect(names.has('whatsapp_reset_workspace')).toBe(true);

      // 1. Persona & Policy settings update
      const updatedPersona = await callJson(client, 'whatsapp_update_persona_settings', {
        persona: { name: 'Fable Copilot', temperature: 0.4, simulateTypingDelay: false },
        policy: { defaultAction: 'reply', minConfidence: 0.8 },
      });
      expect(updatedPersona.success).toBe(true);
      expect(updatedPersona.persona).toMatchObject({ name: 'Fable Copilot' });
      expect(updatedPersona.policy).toMatchObject({ defaultAction: 'reply' });

      // 2. Dry-run simulator
      const sim = await callJson(client, 'whatsapp_simulate_reply', {
        text: 'السلام عليكم، عايز اعرف الأسعار',
        senderName: 'أحمد',
      });
      expect(sim.success).toBe(true);
      expect(sim.decision).toBeDefined();

      // 3. Contact Dossier & CRM Stage & Tags & API Keys (masked)
      const chatId = '201000000001@s.whatsapp.net';
      const dossierRes = await callJsonApproved(client, memory, 'whatsapp_update_contact_dossier', {
        chatId,
        name: 'أحمد علي',
        addFact: 'يفضل الدفع عند الاستلام',
      });
      expect(dossierRes.dossier).toMatchObject({ name: 'أحمد علي' });
      const stageRes = await callJson(client, 'whatsapp_update_contact_stage', {
        chatId,
        stage: 'qualified',
      });
      expect(stageRes.dossier).toMatchObject({ stage: 'qualified' });

      const tagRes = await callJson(client, 'whatsapp_create_tag', { name: 'VIP', color: '#10b981' });
      expect(tagRes.tag).toMatchObject({ name: 'VIP' });

      const keyCreated = await callJsonApproved(client, memory, 'whatsapp_create_api_key', {
        name: 'agent-test-key',
        scopes: ['contacts:read'],
      });
      expect(typeof keyCreated.plaintextKey).toBe('string');
      const keysList = await callJson(client, 'whatsapp_list_api_keys');
      const apiKeys = Array.isArray(keysList.apiKeys) ? keysList.apiKeys : [];
      const listed = isRecord(apiKeys[0]) ? apiKeys[0] : undefined;
      expect(listed?.name).toBe('agent-test-key');
      expect(listed?.keyHash).toBeUndefined();

      // 4. Sales config & catalog
      await callJson(client, 'whatsapp_update_sales_config', { enabled: true, maxDiscountPct: 15 });
      const prod = await callJson(client, 'whatsapp_upsert_sales_product', {
        sku: 'SKU-100',
        name: 'باقة الأعمال',
        priceCents: 50000,
        stockCount: 10,
      });
      expect(prod.item).toMatchObject({ sku: 'SKU-100' });
      const catalog = await callJson(client, 'whatsapp_list_sales_catalog');
      expect(Array.isArray(catalog.items) ? catalog.items : []).toHaveLength(1);

      // 5. BrandBrain sources & retrieval
      await callJson(client, 'whatsapp_add_brand_source', {
        title: 'Shipping Policy',
        content: 'الشحن مجاني للطلبات فوق 1000 جنيه خلال 48 ساعة.',
        authority: 'official',
      });
      const retrieved = await callJson(client, 'whatsapp_retrieve_brand_knowledge', {
        question: 'الشحن',
      });
      expect(Array.isArray(retrieved.evidence)).toBe(true);

      // 6. CEO Executive Settings
      const ceoUpdated = await callJson(client, 'whatsapp_update_ceo_settings', {
        settings: { autoFollowUpEnabled: true, executionMode: 'direct' },
      });
      expect(ceoUpdated.autoFollowUpEnabled).toBe(true);

      // 7. Workspace reset safety guard
      const resetErr = await client.callTool({
        name: 'whatsapp_reset_workspace',
        arguments: { target: 'drafts', confirm: false },
      }).then(() => null, (err: unknown) => err);
      expect(resetErr).toBeInstanceOf(Error);
    } finally {
      await client.close();
      await server.close();
      capabilities.close();
    }
  });

  it('hides and blocks mutating extended tools when readOnly is true', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const moderator = new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }), memory);
    const server = createWhatsAppMcpServer({
      memoryStore: memory,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: moderator,
      readOnly: true,
    });
    const client = await connectClient(server);
    try {
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      expect(names.has('whatsapp_get_persona_settings')).toBe(true);
      expect(names.has('whatsapp_update_persona_settings')).toBe(false);
      expect(names.has('whatsapp_reset_workspace')).toBe(false);

      const res = CallToolResultSchema.parse(
        await client.callTool({ name: 'whatsapp_update_persona_settings', arguments: { persona: { name: 'Hack' } } })
      );
      expect(res.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('serves Streamable HTTP MCP endpoint at /mcp with owner auth and live tool execution', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const mockModel = llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) });
    const moderator = new ModeratorAgent(mockModel, memory);
    const capabilities = createCapabilities(':memory:', mockModel);
    const dashboardToken = ['test', 'owner', 'token', '1234567890'].join('-');

    const app = createApiServer({
      memoryStore: memory,
      moderatorAgent: moderator,
      sse: new SSEBroadcaster(),
      dashboardToken,
      capabilities,
    });

    // Unauthenticated request must fail closed with 401
    const unauth = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Authenticated MCP initialize + tools/list + tools/call
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${dashboardToken}`,
    };

    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-test-agent', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);

    const callRes = await app.request('/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'whatsapp_update_persona_settings',
          arguments: { persona: { name: 'HTTP Connected Agent' } },
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const rawBody: unknown = await callRes.json();
    const body = isRecord(rawBody) ? rawBody : {};
    const result = isRecord(body.result) ? body.result : {};
    const content = Array.isArray(result.content) ? result.content : [];
    const firstContent = isRecord(content[0]) ? content[0] : {};
    const rawText = typeof firstContent.text === 'string' ? firstContent.text : '{}';
    const parsedUnknown: unknown = JSON.parse(rawText);
    const parsed = isRecord(parsedUnknown) ? parsedUnknown : {};
    expect(parsed.success).toBe(true);
    expect(isRecord(parsed.persona) ? parsed.persona.name : undefined).toBe('HTTP Connected Agent');

    capabilities.close();
  });
});
