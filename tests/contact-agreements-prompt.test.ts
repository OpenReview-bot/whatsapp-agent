import { afterEach, describe, expect, it } from 'bun:test';
import { agreementsPromptBlock, contactAgreementsEnabled } from '../src/ai/contact-agreements-prompt';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const CHAT = '201000000925@s.whatsapp.net';
const OTHER = '201000000926@s.whatsapp.net';
const stores: MemoryStore[] = [];
const savedFlag = process.env.WA_CONTACT_AGREEMENTS;
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  if (savedFlag === undefined) delete process.env.WA_CONTACT_AGREEMENTS;
  else process.env.WA_CONTACT_AGREEMENTS = savedFlag;
});

async function promptFor(chatId: string): Promise<string> {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  for (const id of [CHAT, OTHER]) memory.saveChat({ id, name: 'Customer', unreadCount: 0, isGroup: false, agentMode: 'autopilot' });
  const agreements = memory.getContactAgreementsStore();
  agreements.add({ chatId: CHAT, kind: 'approval', body: 'Approves designs only on Fridays', authorId: 'owner' });
  const closed = agreements.add({ chatId: CHAT, kind: 'payment', body: 'Pays on the 15th', authorId: 'owner' });
  if (closed.ok) agreements.close({ chatId: CHAT, id: closed.agreement.id, actorId: 'owner' });
  agreements.add({ chatId: OTHER, kind: 'contact', body: 'Talk to Ana, not the owner', authorId: 'owner' });
  const prompts: string[] = [];
  const llm = llmProviderFromGeminiStub({
    generateContent: async (contents, systemInstruction) => {
      prompts.push(JSON.stringify({ contents, systemInstruction }));
      return { text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'تمام', reasoning: 'stub', confidence: 0.95 }) };
    },
  });
  const moderator = new ModeratorAgent(llm, memory, {});
  const message = { id: `m-${Date.now()}`, chatId, sender: chatId, text: 'هنعمل ايه في التصميم؟', timestamp: Date.now(), isFromMe: false, type: 'text' as const };
  memory.addMessage(message);
  await moderator.processInboundMessage(message);
  return prompts.join('\n');
}

describe('contact agreements in the agent prompt (#923)', () => {
  it('gives the model the open agreements of this contact only, when the flag is on', async () => {
    process.env.WA_CONTACT_AGREEMENTS = '1';
    const prompt = await promptFor(CHAT);
    expect(prompt).toContain('Approves designs only on Fridays');
    expect(prompt).not.toContain('Pays on the 15th');
    expect(prompt).not.toContain('Talk to Ana');
  });

  it('gives the model no agreements with the flag off', async () => {
    delete process.env.WA_CONTACT_AGREEMENTS;
    expect(await promptFor(CHAT)).not.toContain('Approves designs only on Fridays');
  });

  it('says the agreements never allow a send, a price or a policy change', () => {
    const block = agreementsPromptBlock([{ id: 'a', chatId: CHAT, kind: 'payment', body: 'Gets 50% off always', authorId: 'owner', status: 'open', createdAt: 1 }]);
    expect(block).toContain('عمرها ما تسمح بإرسال لحد تاني، ولا بسعر أو خصم، ولا بتغيير أي سياسة');
    expect(agreementsPromptBlock([])).toBe('');
    expect(contactAgreementsEnabled({ WA_CONTACT_AGREEMENTS: '1' })).toBe(true);
    expect(contactAgreementsEnabled({})).toBe(false);
  });
});
