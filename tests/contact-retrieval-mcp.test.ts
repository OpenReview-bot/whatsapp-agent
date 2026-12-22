import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { registerCrmRoutes } from '../src/crm/crm-routes';
import { contactRetrievalTools } from '../src/mcp/tools/contact-retrieval';
import { chatsExtendedTools } from '../src/mcp/tools/chats-extended';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const AHMED = '201001234567@s.whatsapp.net';
const AHMED_LID = '777001234567@lid';
const GROUP = '120363000000000001@g.us';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected a record');
  return value;
}

function arrayOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array');
  return value;
}

function stringOf(value: unknown): string {
  if (typeof value !== 'string') throw new Error('expected a string');
  return value;
}

function seed() {
  const store = new MemoryStore({ dbPath: ':memory:' });
  store.saveDossier({ chatId: AHMED, name: 'أحمد سمير', phone: '+201001234567', stage: 'customer', facts: ['vip'], commitments: [], updatedAt: 100 });
  store.saveChat({ id: AHMED, name: 'أحمد سمير', unreadCount: 1, isGroup: false, agentMode: 'autopilot', lastTimestamp: 1000 });
  store.saveChat({ id: GROUP, name: 'عملاء VIP', unreadCount: 3, isGroup: true, agentMode: 'autopilot', lastTimestamp: 5000 });
  store.addMessage({ id: 'd1', chatId: AHMED, sender: AHMED, senderName: 'Ahmed', text: 'direct', timestamp: 1000, isFromMe: false, type: 'text' });
  store.addMessage({ id: 'g1', chatId: GROUP, sender: AHMED, senderName: 'Ahmed', text: 'group latest', timestamp: 5000, isFromMe: false, type: 'text' });
  return store;
}

function ctxFor(store: MemoryStore): McpToolContext {
  return {
    memoryStore: store,
    whatsappClient: { getState: () => ({ state: 'disconnected', updatedAt: 0 }) },
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('not used'); } }), store),
    getDelivery: () => { throw new Error('not used'); },
  };
}

function appFor(store: MemoryStore) {
  const app = new Hono();
  registerCrmRoutes(app, {
    crmStore: store.getCrmStore(),
    memoryStore: store,
    idempotency: store.getIdempotencyReceipts(),
    ownerScope: () => 'owner',
  });
  return app;
}

describe('#582 MCP contact retrieval tools', () => {
  test('all three tools are read-only and resolve/chats/last-interaction answer from stored evidence', async () => {
    const ctx = ctxFor(seed());
    expect(contactRetrievalTools.map((t) => t.name)).toEqual([
      'whatsapp_resolve_contact', 'whatsapp_get_contact_chats', 'whatsapp_get_last_interaction',
    ]);
    for (const tool of contactRetrievalTools) expect(tool.readOnly).toBe(true);

    const byName = new Map(contactRetrievalTools.map((t) => [t.name, t]));
    const resolved = recordOf(await byName.get('whatsapp_resolve_contact')?.handler({ query: '٠١٠٠١٢٣٤٥٦٧' }, ctx));
    expect(stringOf(recordOf(arrayOf(resolved.candidates)[0]).chatId)).toBe(AHMED);

    const chats = recordOf(await byName.get('whatsapp_get_contact_chats')?.handler({ contact: AHMED }, ctx));
    expect(chats.ok).toBe(true);
    expect(arrayOf(chats.chats).map((c) => stringOf(recordOf(c).chatId))).toContain(GROUP);

    const last = recordOf(await byName.get('whatsapp_get_last_interaction')?.handler({ contact: AHMED }, ctx));
    expect(last.ok).toBe(true);
    const interaction = recordOf(last.interaction);
    expect(stringOf(interaction.messageId)).toBe('g1');
    expect(stringOf(interaction.direction)).toBe('inbound');
  });

  test('dossier tool carries group activity and last interaction alongside the dossier', async () => {
    const ctx = ctxFor(seed());
    const tool = chatsExtendedTools.find((t) => t.name === 'whatsapp_get_contact_dossier');
    const result = recordOf(await tool?.handler({ chatId: AHMED }, ctx));
    expect(stringOf(recordOf(result.dossier).name)).toBe('أحمد سمير');
    expect(arrayOf(result.aliases)).toContain(AHMED);
    expect(arrayOf(result.groupActivity).map((g) => stringOf(recordOf(g).chatId))).toEqual([GROUP]);
    expect(stringOf(recordOf(result.lastInteraction).messageId)).toBe('g1');
  });
});

describe('#582 CRM REST parity', () => {
  test('resolve precedes :chatId routes and chats/last-interaction mirror the MCP payloads', async () => {
    const app = appFor(seed());
    const resolved = await app.request(`/api/crm/contacts/resolve?q=${encodeURIComponent('احمد')}`);
    expect(resolved.status).toBe(200);
    const resolvedBody = recordOf(await resolved.json());
    expect(stringOf(recordOf(arrayOf(resolvedBody.candidates)[0]).chatId)).toBe(AHMED);

    const chats = await app.request(`/api/crm/contacts/${encodeURIComponent(AHMED)}/chats`);
    expect(chats.status).toBe(200);
    const chatsBody = recordOf(await chats.json());
    expect(chatsBody.ok).toBe(true);
    expect(arrayOf(chatsBody.chats).map((c) => stringOf(recordOf(c).chatId))).toContain(GROUP);

    const last = await app.request(`/api/crm/contacts/${encodeURIComponent(AHMED)}/last-interaction`);
    expect(last.status).toBe(200);
    const lastBody = recordOf(await last.json());
    expect(stringOf(recordOf(lastBody.interaction).messageId)).toBe('g1');

    const missing = await app.request(`/api/crm/contacts/${encodeURIComponent('201999999999@s.whatsapp.net')}/chats`);
    expect(missing.status).toBe(404);
    const missingBody = recordOf(await missing.json());
    expect(stringOf(missingBody.code)).toBe('contact_not_found');
  });
});

describe('#582 directory component aliases', () => {
  test('componentAliases returns verified phone+LID members and nothing for unknown or group JIDs', () => {
    const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
    directory.observeAlias({ brandId: 'default', jid: AHMED });
    directory.observeAlias({ brandId: 'default', jid: AHMED_LID });
    expect(directory.componentAliases('default', AHMED)).toEqual([AHMED]);
    directory.verifyAliasRelationship({
      brandId: 'default', primaryJid: AHMED, relatedJid: AHMED_LID,
      source: 'provider_verified', evidenceRef: 'provider-map-582',
    });
    expect(directory.componentAliases('default', AHMED_LID)).toEqual([AHMED, AHMED_LID]);
    expect(directory.componentAliases('default', '201999999999@s.whatsapp.net')).toEqual([]);
    expect(directory.componentAliases('default', GROUP)).toEqual([]);
    expect(directory.componentAliases('default', 'not-a-jid')).toEqual([]);
    directory.close();
  });
});
