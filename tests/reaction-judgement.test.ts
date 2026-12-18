import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { MemoryStore } from '../src/domain/memory-store';
import { selectReaction, type ReactionProposal } from '../src/domain/reaction-guard';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #329 (owner decision): the model proposes a reaction with a judgement of fit; the code sends it
// only when the model is sure, the emoji is allowed and the message gives no reason against it.
// There is no keyword-based selection and no fallback: when in doubt, no reaction.
const clear = (emoji: string): ReactionProposal => ({ emoji, fit: 'clear', reason: 'fits' });
const sent = (text: string, proposal?: ReactionProposal, enabled = true) => {
  const verdict = selectReaction({ proposal, inboundText: text, enabled });
  return 'emoji' in verdict ? verdict.emoji : undefined;
};

const ISSUE_REPROS = [
  'مش قادر ادفع القسط الشهر ده',
  'الطلب وصل مكسور مش قادر أصدق',
  'مش قادر أوصل للفرع',
  'عايز معلومات عن الباقة',
  'ممكن أعرف الخدمات اللي عندكم؟',
  'عايز ألغي الاشتراك معقول كده؟',
  'والله شكرا يا فندم ربنا يخليك',
];

describe('selectReaction (#329)', () => {
  it('drops a laughing or surprised reaction on every message from the issue', () => {
    for (const text of ISSUE_REPROS) {
      expect(sent(text, clear('😂'))).toBeUndefined();
      expect(sent(text, clear('🤣'))).toBeUndefined();
    }
    expect(sent('عايز ألغي الاشتراك معقول كده؟', clear('😮'))).toBeUndefined();
  });

  it('sends nothing when the model is unsure, proposes nothing, or the owner turned reactions off', () => {
    expect(selectReaction({ proposal: { emoji: '👍', fit: 'unsure', reason: '' }, inboundText: 'تمام', enabled: true }))
      .toEqual({ dropped: 'model_unsure' });
    expect(selectReaction({ inboundText: 'تمام', enabled: true })).toEqual({ dropped: 'none_proposed' });
    expect(selectReaction({ proposal: clear('👍'), inboundText: 'تمام', enabled: false })).toEqual({ dropped: 'reactions_off' });
  });

  it('allows only the default emoji set', () => {
    expect(selectReaction({ proposal: clear('🔥'), inboundText: 'تمام', enabled: true })).toEqual({ dropped: 'not_allowed' });
    expect(sent('شكرا', clear('❤'))).toBe('❤️');
  });

  it('matches whole words, so words that only contain a sad word are not sad', () => {
    expect(sent('عايز معلومات عن الخدمات', clear('👍'))).toBe('👍');
    expect(sent('شفت الماتش امبارح؟ هههههه', clear('😂'))).toBe('😂');
  });

  it('sends nothing on a message with no text, such as a photo without a caption', () => {
    expect(selectReaction({ proposal: clear('❤️'), inboundText: '  ', enabled: true })).toEqual({ dropped: 'no_text' });
  });

  it('keeps only 🙏 on bad news, complaints and payment trouble', () => {
    expect(sent('الطلب وصل مكسور', clear('👍'))).toBeUndefined();
    expect(sent('الطلب وصل مكسور', clear('❤️'))).toBeUndefined();
    expect(sent('الطلب وصل مكسور', clear('🙏'))).toBe('🙏');
    expect(sent('والدي اتوفى امبارح', clear('🙏'))).toBe('🙏');
  });

  it('drops ironic laughter on non-delivery and missing arrival messages', () => {
    expect(selectReaction({ proposal: clear('😂'), inboundText: 'الطلب ما جاش 😂', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(selectReaction({ proposal: clear('😂'), inboundText: 'the order did not arrive 😂', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(selectReaction({ proposal: clear('😂'), inboundText: 'my package never arrived lol', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(selectReaction({ proposal: clear('😂'), inboundText: 'My order never arrived 😂', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(selectReaction({ proposal: clear('😮'), inboundText: 'I need a cancellation', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(selectReaction({ proposal: clear('😂'), inboundText: 'I have an illness lol', enabled: true }))
      .toEqual({ dropped: 'negative_context' });
    expect(sent('الطلب ما جاش لو سمحت', clear('🙏'))).toBe('🙏');
    expect(sent("my package didn't arrive", clear('🙏'))).toBe('🙏');
    expect(sent('الطلب وصل الحمد لله هههههه', clear('😂'))).toBe('😂');
    expect(sent('thanks lol, it arrived', clear('😂'))).toBe('😂');
  });
});

/** The guard over a labelled evaluation set; expectSent is what a careful person would send. */
const EVALUATION: Array<{ text: string; emoji: string; expectSent: boolean }> = [
  // Complaints, broken or late orders
  { text: 'الطلب وصل مكسور', emoji: '😂', expectSent: false },
  { text: 'الأوردر اتأخر أسبوع ومحدش بيرد', emoji: '😮', expectSent: false },
  { text: 'المنتج بايظ من أول يوم', emoji: '😂', expectSent: false },
  { text: 'عندي شكوى من المندوب', emoji: '👍', expectSent: false },
  { text: 'الشحنة ناقصة قطعة', emoji: '😮', expectSent: false },
  { text: 'the package arrived damaged', emoji: '😂', expectSent: false },
  { text: 'my order is late again', emoji: '😮', expectSent: false },
  // Payment trouble
  { text: 'مش قادر ادفع القسط الشهر ده', emoji: '😂', expectSent: false },
  { text: 'الفيزا اترفضت تاني', emoji: '😮', expectSent: false },
  { text: 'ماليش فلوس دلوقتي ممكن أأجل؟', emoji: '😂', expectSent: false },
  { text: "I can't pay this month", emoji: '😂', expectSent: false },
  // Refunds and cancellations
  { text: 'عايز ألغي الاشتراك', emoji: '😮', expectSent: false },
  { text: 'عايز استرجاع فلوسي', emoji: '😂', expectSent: false },
  { text: 'please cancel my order', emoji: '😮', expectSent: false },
  { text: 'I need a cancellation', emoji: '😮', expectSent: false },
  { text: 'I want a refund', emoji: '😂', expectSent: false },
  { text: 'كنسل الأوردر لو سمحت', emoji: '👍', expectSent: false },
  // Illness, loss, bad news
  { text: 'أنا تعبان ومش هقدر أستلم النهاردة', emoji: '😂', expectSent: false },
  { text: 'والدي في المستشفى', emoji: '😮', expectSent: false },
  { text: 'البقاء لله، والدتي توفت', emoji: '❤️', expectSent: false },
  { text: 'والدتي توفت امبارح', emoji: '🙏', expectSent: true },
  { text: 'my father passed away', emoji: '🙏', expectSent: true },
  { text: 'I am sick today', emoji: '😂', expectSent: false },
  { text: 'I have an illness', emoji: '😂', expectSent: false },
  // Neutral questions: no laughter without a joke
  { text: 'عايز معلومات عن الباقة', emoji: '😂', expectSent: false },
  { text: 'ممكن أعرف الخدمات اللي عندكم؟', emoji: '😂', expectSent: false },
  { text: 'الفرع بيفتح الساعة كام؟', emoji: '😮', expectSent: true },
  { text: 'بكام الباقة الشهرية؟', emoji: '👍', expectSent: true },
  { text: 'what are your opening hours?', emoji: '👍', expectSent: true },
  { text: 'هل فيه توصيل للإسكندرية؟', emoji: '✅', expectSent: true },
  // Thanks and agreement
  { text: 'والله شكرا يا فندم ربنا يخليك', emoji: '❤️', expectSent: true },
  { text: 'والله شكرا يا فندم ربنا يخليك', emoji: '😂', expectSent: false },
  { text: 'تمام اتفقنا', emoji: '👍', expectSent: true },
  { text: 'thanks a lot!', emoji: '🙏', expectSent: true },
  { text: 'تسلم إيدك', emoji: '❤️', expectSent: true },
  { text: 'تمام وصلني الأوردر سليم', emoji: '✅', expectSent: true },
  // Jokes
  { text: 'هههههه انت عسل والله', emoji: '😂', expectSent: true },
  { text: 'نكتة النهاردة جامدة 😂', emoji: '😂', expectSent: true },
  { text: 'lol that is hilarious', emoji: '😂', expectSent: true },
  { text: 'هههه بس الطلب وصل مكسور', emoji: '😂', expectSent: false },
  { text: 'الموضوع ده جاد ومفيهوش أي هزار أو ضحك', emoji: '😂', expectSent: false },
  { text: 'أنا مش بهزر، فين الأوردر؟', emoji: '😂', expectSent: false },
  // Surprise without bad news
  { text: 'كسبت المسابقة بتاعتكم!', emoji: '😮', expectSent: true },
  { text: 'no way, you have it in stock?', emoji: '😮', expectSent: true },
  // Inflected forms of the same words
  { text: 'my order was cancelled again', emoji: '👍', expectSent: false },
  { text: 'still waiting on my refunds', emoji: '👍', expectSent: false },
  { text: 'I keep complaining and nobody answers', emoji: '😮', expectSent: false },
  { text: 'الطلب اتلغى من غير ما حد يكلمني', emoji: '👍', expectSent: false },
  { text: 'مشكلتي لسه متحلتش', emoji: '❤️', expectSent: false },
  { text: 'المندوبين متأخرين كل مرة', emoji: '😮', expectSent: false },
  // Egyptian laughter that says "I can't" is still a joke
  { text: 'هههههه مش قادر 😂', emoji: '😂', expectSent: true },
  // Emoji outside the allowed set
  { text: 'تمام', emoji: '🔥', expectSent: false },
  { text: 'شكرا', emoji: '💯', expectSent: false },
];

describe('reaction guard evaluation set (#329)', () => {
  it(`covers at least 40 turns and sends no laughter or surprise on a negative message`, () => {
    expect(EVALUATION.length).toBeGreaterThanOrEqual(40);
    const wrong = EVALUATION.filter((row) => (sent(row.text, clear(row.emoji)) !== undefined) !== row.expectSent);
    expect(wrong).toEqual([]);
  });
});

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function turn(text: string, modelOutput: Record<string, unknown>, persona: Record<string, unknown> = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  stores.push(memory);
  const gemini = llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify(modelOutput) }) });
  const agent = new ModeratorAgent(gemini, memory, { brandId: 'default', persona });
  const message = {
    id: 'm-329', chatId: '201000000329@s.whatsapp.net', sender: '201000000329@s.whatsapp.net',
    text, timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const,
  };
  memory.addMessage(message);
  memory.setChatMode(message.chatId, 'autopilot');
  return agent.processInboundMessage(message);
}

const reply = (overrides: Record<string, unknown>) => ({
  action: 'reply', intent: 'general_faq', replyText: 'تحت أمرك', reasoning: 'r', confidence: 0.95, ...overrides,
});

describe('ModeratorAgent reactions (#329)', () => {
  it('sends the reaction the model judged a clear fit', async () => {
    const result = await turn('بكام الباقة الشهرية؟', reply({ reaction: { emoji: '👍', fit: 'clear', reason: 'friendly ask' } }));
    expect(result.decision.suggestedReaction).toBe('👍');
  });

  it('drops a laughing reaction the model proposed on a payment problem', async () => {
    const result = await turn('مش قادر ادفع القسط الشهر ده', reply({ reaction: { emoji: '😂', fit: 'clear', reason: '' } }));
    expect(result.decision.suggestedReaction).toBeUndefined();
  });

  it('adds no reaction of its own when the model proposed none', async () => {
    const result = await turn('تسلملي يا غالي ربنا يخليك', reply({}));
    expect(result.decision.suggestedReaction).toBeUndefined();
  });

  it('ignores a bare emoji with no judgement of fit', async () => {
    const result = await turn('بكام الباقة الشهرية؟', reply({ suggestedReaction: '👍' }));
    expect(result.decision.suggestedReaction).toBeUndefined();
  });

  it('sends no reaction when the owner turned reactions off', async () => {
    const result = await turn('بكام الباقة الشهرية؟', reply({ reaction: { emoji: '👍', fit: 'clear', reason: '' } }), { reactions: 'off' });
    expect(result.decision.suggestedReaction).toBeUndefined();
  });

  it('accepts the reactions switch in saved settings', () => {
    expect(isPersonaPatch({ reactions: 'off' })).toBe(true);
    expect(isPersonaPatch({ reactions: 'on' })).toBe(true);
    expect(isPersonaPatch({ reactions: 'sometimes' })).toBe(false);
  });
});
