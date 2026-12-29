import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const LINK = 'https://wa.me/c/201000000123';
const CHAT = '201000000088@s.whatsapp.net';
const stores: MemoryStore[] = [];
const savedFlag = process.env.WA_CATALOG_LINK;
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  if (savedFlag === undefined) delete process.env.WA_CATALOG_LINK;
  else process.env.WA_CATALOG_LINK = savedFlag;
});

async function promptFor(catalogLink: string | undefined): Promise<string> {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  memory.saveChat({ id: CHAT, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  const prompts: string[] = [];
  const llm = llmProviderFromGeminiStub({
    generateContent: async (contents, systemInstruction) => {
      prompts.push(JSON.stringify({ contents, systemInstruction }));
      return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'تحت أمرك', reasoning: 'stub', confidence: 0.95 }) };
    },
  });
  const moderator = new ModeratorAgent(llm, memory, { persona: catalogLink === undefined ? {} : { catalogLink } });
  const message = { id: `m-${prompts.length}-${Date.now()}`, chatId: CHAT, sender: CHAT, text: 'ابعتلي المنيو', timestamp: Date.now(), isFromMe: false, type: 'text' as const };
  memory.addMessage(message);
  await moderator.processInboundMessage(message);
  return prompts.join('\n');
}

describe('catalog link in the agent prompt (#970)', () => {
  it('gives the model the configured link verbatim when the flag is on', async () => {
    process.env.WA_CATALOG_LINK = '1';
    expect(await promptFor(LINK)).toContain(LINK);
  });

  it('gives the model no catalog link with the flag off or the link unset', async () => {
    delete process.env.WA_CATALOG_LINK;
    expect(await promptFor(LINK)).not.toContain('wa.me/c/');
    process.env.WA_CATALOG_LINK = '1';
    expect(await promptFor(undefined)).not.toContain('wa.me/c/');
  });
});
