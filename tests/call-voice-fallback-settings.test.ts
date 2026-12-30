import { describe, expect, it } from 'bun:test';
import {
  CALL_FALLBACK_DEFAULT_VOICE_TEXT, CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH, decodeAssistantSettings, isPersonaPatch,
} from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { settingsTools } from '../src/mcp/tools/settings';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { isRecord } from '../src/domain/sqlite-values';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #1057: the owner's two settings for the voice-note call fallback.

function agent() {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  return { memoryStore, moderatorAgent };
}

describe('voice-note call fallback settings (#1057)', () => {
  it('validates the mode and caps the spoken wording', () => {
    for (const mode of ['text', 'voice', 'voice+text']) expect(isPersonaPatch({ callFallbackMode: mode })).toBe(true);
    expect(isPersonaPatch({ callFallbackMode: 'call_back' })).toBe(false);
    expect(isPersonaPatch({ callFallbackVoiceText: '' })).toBe(true);
    expect(isPersonaPatch({ callFallbackVoiceText: 'x'.repeat(CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH) })).toBe(true);
    expect(isPersonaPatch({ callFallbackVoiceText: 'x'.repeat(CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH + 1) })).toBe(false);
    expect(decodeAssistantSettings({ persona: { callFallbackMode: 7 } })).toBeNull();
  });

  it('defaults to text, with a prefilled voice wording that says it is the assistant', () => {
    const { memoryStore, moderatorAgent } = agent();
    const persona = moderatorAgent.getPersona();
    expect(persona.callFallbackMode).toBe('text');
    expect(persona.callFallbackVoiceText).toBe(CALL_FALLBACK_DEFAULT_VOICE_TEXT);
    expect(CALL_FALLBACK_DEFAULT_VOICE_TEXT).toContain('المساعد الآلي');
    expect(CALL_FALLBACK_DEFAULT_VOICE_TEXT.length).toBeLessThanOrEqual(CALL_FALLBACK_VOICE_TEXT_MAX_LENGTH);
    memoryStore.close();
  });

  it('the MCP settings tool saves a voice mode and refuses an unknown one', async () => {
    const { memoryStore, moderatorAgent } = agent();
    const sendIntents = new SendIntentService({ memoryStore, sendText: async () => ({ messageId: 'x' }) });
    const ctx: McpToolContext = { memoryStore, moderatorAgent, whatsappClient: new WhatsAppSocketClient(), getDelivery: () => sendIntents };
    const tool = settingsTools.find((candidate) => candidate.name === 'whatsapp_update_persona_settings');
    if (!tool) throw new Error('settings tool missing');
    expect(tool.handler({ persona: { callFallbackMode: 'video' } }, ctx)).rejects.toThrow();
    const result: unknown = await tool.handler({ persona: { callFallbackMode: 'voice+text', callFallbackVoiceText: 'أهلاً' } }, ctx);
    if (!isRecord(result) || !isRecord(result.persona)) throw new Error('Expected persona in MCP result');
    expect(result.persona.callFallbackMode).toBe('voice+text');
    expect(moderatorAgent.getPersona().callFallbackVoiceText).toBe('أهلاً');
    memoryStore.close();
  });
});
