import { afterEach, describe, expect, it } from 'bun:test';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';
import { DEFAULT_MODERATOR_PERSONA, ModeratorAgent } from '../src/ai/moderator-agent';
import { DIALECT_PRESETS, dialectStyleFragment } from '../src/ai/persona-presets';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import type { ChatMessage } from '../src/domain/types';

// WA-AUDIT-09 (#252): neutral defaults, owner-chosen dialect, and no autopilot before the persona is saved.
const CHAT = '201000000001@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function makeStore(): MemoryStore {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  return memory;
}

function replyingModel(captured: { systemInstruction: string }) {
  return {
    generateContent: async (_contents: unknown, options?: { systemInstruction?: string }) => {
      captured.systemInstruction = options?.systemInstruction ?? '';
      return { text: JSON.stringify({ action: 'reply', intent: 'greeting', replyText: 'Hello', reasoning: 'Greeting', confidence: 0.99 }) };
    },
  };
}

const inbound: ChatMessage = { id: 'm1', chatId: CHAT, sender: CHAT, text: 'Hi', timestamp: Date.now(), isFromMe: false, type: 'text' };

describe('neutral persona defaults (WA-AUDIT-09, #252)', () => {
  it('ships no personal name and no single-market dialect by default', () => {
    const serialized = JSON.stringify(DEFAULT_MODERATOR_PERSONA);
    expect(DEFAULT_MODERATOR_PERSONA.name).toBe('Assistant');
    expect(serialized).not.toContain('ممدوح');
    expect(serialized).not.toContain('مصري');
    expect(serialized).not.toContain('ar-EG');
  });

  it('offers Egyptian, Gulf, Modern Standard Arabic and English presets with distinct style fragments', () => {
    expect(DIALECT_PRESETS.map((preset) => preset.language)).toEqual(['ar-EG', 'ar-SA', 'ar', 'en']);
    const fragments = DIALECT_PRESETS.map((preset) => dialectStyleFragment(preset.language));
    expect(new Set(fragments).size).toBe(DIALECT_PRESETS.length);
    expect(fragments.every((fragment) => fragment.length > 0)).toBe(true);
    expect(dialectStyleFragment('fr-FR')).toBe('');
  });

  it('adds the chosen dialect fragment to the system instruction', async () => {
    const captured = { systemInstruction: '' };
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(replyingModel(captured)), makeStore());
    agent.updatePersona({ language: 'ar-SA' });
    await agent.processInboundMessage(inbound, { dryRun: true });
    expect(captured.systemInstruction).toContain(dialectStyleFragment('ar-SA'));
    expect(captured.systemInstruction).not.toContain(dialectStyleFragment('ar-EG'));
  });
});

describe('autopilot requires a saved persona (WA-AUDIT-09, #252)', () => {
  it('keeps an autopilot chat on drafts until the persona is saved, then replies', async () => {
    const agent = new ModeratorAgent(llmProviderFromGeminiStub(replyingModel({ systemInstruction: '' })), makeStore(), { requirePersonaSetup: true });
    expect(agent.isPersonaConfigured()).toBe(false);

    const before = await agent.processInboundMessage(inbound, { dryRun: true });
    expect(before.shouldSendImmediately).toBe(false);
    expect(before.draftCreated).toBeDefined();

    agent.updatePersona({ name: 'Nour', language: 'ar-EG' });
    expect(agent.isPersonaConfigured()).toBe(true);
    const after = await agent.processInboundMessage({ ...inbound, id: 'm2' }, { dryRun: true });
    expect(after.shouldSendImmediately).toBe(true);
  });

  it('treats an install that already saved assistant settings as configured', () => {
    const memory = makeStore();
    new ModeratorAgent(llmProviderFromGeminiStub(replyingModel({ systemInstruction: '' })), memory).updatePolicy({ minConfidence: 0.8 });
    const restarted = new ModeratorAgent(llmProviderFromGeminiStub(replyingModel({ systemInstruction: '' })), memory, { requirePersonaSetup: true });
    expect(restarted.isPersonaConfigured()).toBe(true);
  });

  it('refuses to switch a chat to autopilot over the API until the persona is saved', async () => {
    const memory = makeStore();
    const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(replyingModel({ systemInstruction: '' })), memory, { requirePersonaSetup: true });
    const app = createApiServer({ memoryStore: memory, moderatorAgent, sse: new SSEBroadcaster() });
    const setMode = (mode: string) => app.request(`/api/chats/${encodeURIComponent(CHAT)}/mode`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }),
    });

    const persona = await (await app.request('/api/persona')).json();
    expect(persona.personaConfigured).toBe(false);
    const refused = await setMode('autopilot');
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe('persona_not_configured');
    expect((await setMode('copilot')).status).toBe(200);

    const saved = await app.request('/api/persona', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ persona: { name: 'Nour', language: 'ar-SA' } }),
    });
    expect((await saved.json()).personaConfigured).toBe(true);
    expect((await setMode('autopilot')).status).toBe(200);
  });
});
