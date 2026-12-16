import { describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { GeminiClient } from '../src/ai/gemini-client';
import { MemoryStore } from '../src/domain/memory-store';
import { extractCommercialClaims } from '../src/domain/commercial-claims';
import type { ChatMessage } from '../src/domain/types';
import { testDataDir } from './helpers/test-data-dir';

// #335: the register check runs on the finished reply, after formatting and the disclosure line and
// before the reply is split. It reports by default, applies the safe edits only when the owner asks,
// and never lets an edit change the commercial claims #320 verifies.

// A stock opener, an em dash and a semicolon: three findings the safe edits can take out.
const SCRIPTED = 'بالتأكيد! يسعدني مساعدتك — الباقة الشهرية مناسبة جداً؛ وفيها كل المميزات.';

const claims = (text: string) => extractCommercialClaims(text).map((claim) => claim.text);

function makeAgent(reply: string, registerCheck?: 'off' | 'report' | 'fix') {
  const memory = new MemoryStore({ dataDir: testDataDir('memory-register') });
  const client = new GeminiClient({ apiKey: 'test-key' });
  let seenPrompt = '';
  client.generateContent = async (contents: unknown) => {
    seenPrompt = JSON.stringify(contents);
    return {
      text: JSON.stringify({
        action: 'reply',
        intent: 'general',
        replyText: reply,
        reasoning: 'plain answer',
        confidence: 0.95
      })
    };
  };
  const agent = new ModeratorAgent(client, memory);
  if (registerCheck) agent.updatePersona({ registerCheck });
  const incoming: ChatMessage = {
    id: 'msg-register',
    chatId: 'contact-register@s.whatsapp.net',
    sender: 'contact-register@s.whatsapp.net',
    text: 'عايز أعرف عن الباقة',
    timestamp: Date.now(),
    isFromMe: false,
    type: 'text'
  };
  return { agent, incoming, prompt: () => seenPrompt, memory };
}

describe('register check in the moderator (#335)', () => {
  it('reports what it found and leaves the reply as the model wrote it by default', async () => {
    const { agent, incoming } = makeAgent(SCRIPTED);
    const result = await agent.processInboundMessage(incoming);

    const kinds = (result.decision.registerFindings ?? []).map((finding) => finding.kind);
    expect(kinds).toContain('stock_phrase');
    expect(kinds).toContain('punctuation');
    expect(result.decision.replyText).toContain('بالتأكيد');
    expect(result.decision.reasoning).toContain('[Register:');
  });

  it('applies the safe edits when the owner sets fix, and keeps the commercial claims identical', async () => {
    const { agent, incoming } = makeAgent(SCRIPTED, 'fix');
    const result = await agent.processInboundMessage(incoming);

    const replyText = result.decision.replyText ?? '';
    expect(replyText).not.toContain('بالتأكيد');
    expect(replyText).not.toContain('—');
    expect(replyText).not.toContain('؛');
    expect(replyText).toContain('الباقة الشهرية');
    expect(claims(replyText)).toEqual(claims(SCRIPTED));
    // The findings are still recorded: an edit does not hide what was wrong.
    expect(result.decision.registerFindings?.length).toBeGreaterThan(0);
  });

  it('checks nothing when the owner turns it off', async () => {
    const { agent, incoming } = makeAgent(SCRIPTED, 'off');
    const result = await agent.processInboundMessage(incoming);

    expect(result.decision.registerFindings).toBeUndefined();
    expect(result.decision.replyText).toContain('بالتأكيد');
  });

  it('tells the prompt whether this turn starts the conversation', async () => {
    const { agent, incoming, prompt } = makeAgent('أهلاً بيك، تحب تعرف إيه؟');
    await agent.processInboundMessage(incoming);
    expect(prompt()).toContain('بداية محادثة: نعم');
  });
});
