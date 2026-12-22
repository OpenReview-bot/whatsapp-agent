import { expect, test } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { SSEBroadcaster } from '../src/server/sse';
import { createApiServer } from '../src/server/api';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const chatId = '201111111111@s.whatsapp.net';

test('voice API synthesizes in the configured voice and sends one native voice note per mutation', async () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const client = new WhatsAppSocketClient();
  const sent: Array<{ chatId: string; bytes: number }> = [];
  client.sendVoiceNote = async (to, audio) => { sent.push({ chatId: to, bytes: audio.length }); return { messageId: 'voice-native' }; };
  client.sendMessage = async () => { throw new Error('Text must not be sent for a voice note'); };
  const synthesized: string[] = [];
  const voiceSynthesizer = new VoiceSynthesizer({ provider: 'api_key', apiKey: 'unused' });
  voiceSynthesizer.synthesizeVoice = async (text) => { synthesized.push(text); return Buffer.from('OggS-fixture'); };
  const app = createApiServer({
    memoryStore: memory, whatsappClient: client, voiceSynthesizer, sse: new SSEBroadcaster(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: ['test', 'key'].join('-') })), memory),
  });
  const request = (body: unknown) => app.request('/api/chats/' + encodeURIComponent(chatId) + '/voice', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    expect((await request({ text: '   ' })).status).toBe(400);
    const first = await request({ text: 'أهلاً، الـ report هيوصلك بكرة', clientMutationId: 'voice-1' });
    const repeated = await request({ text: 'أهلاً، الـ report هيوصلك بكرة', clientMutationId: 'voice-1' });
    expect(first.status).toBe(200);
    expect(repeated.status).toBe(200);
    expect(sent).toEqual([{ chatId, bytes: 12 }]);
    expect(synthesized).toEqual(['أهلاً، الـ report هيوصلك بكرة']);
    const intent = memory.getSendLedger().getBySource({ sourceKind: 'ui', sourceId: 'voice-1', sourceRevision: 1, actionKind: 'voice' });
    expect(intent?.state).toBe('accepted');
  } finally { memory.close(); }
});

test('voice API reports unavailable without a synthesizer', async () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const app = createApiServer({
    memoryStore: memory, whatsappClient: new WhatsAppSocketClient(), sse: new SSEBroadcaster(),
    moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: ['test', 'key'].join('-') })), memory),
  });
  try {
    const res = await app.request('/api/chats/' + encodeURIComponent(chatId) + '/voice', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(503);
  } finally { memory.close(); }
});
