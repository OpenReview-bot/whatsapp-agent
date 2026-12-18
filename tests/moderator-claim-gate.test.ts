import { afterEach, describe, expect, it } from 'bun:test';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { extractCommitments, type Commitment } from '../src/domain/commercial-claims';
import { MemoryStore } from '../src/domain/memory-store';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// #320: a price, a discount or a promise in a moderator reply that nothing in the turn backs up is
// held as a draft before it goes out on its own. The check is code, with no model call.
const CHAT = '201000000320@s.whatsapp.net';

const memories: MemoryStore[] = [];
afterEach(() => {
  for (const memory of memories.splice(0)) memory.close();
});

async function runTurn(replyText: string, inbound = 'عايز أعرف تفاصيل الباقة', options: { mode?: 'autopilot' | 'copilot'; action?: string; extracts?: Record<string, unknown> } = {}) {
  const memory = new MemoryStore({ dbPath: ':memory:' });
  memories.push(memory);
  const gemini = llmProviderFromGeminiStub({
    generateContent: async () => ({
      text: JSON.stringify({ action: options.action ?? 'reply', intent: 'general_faq', replyText, reasoning: 'answer', confidence: 0.95, ...options.extracts }),
    }),
  });
  const moderator = new ModeratorAgent(gemini, memory);
  const message = { id: `m-${crypto.randomUUID()}`, chatId: CHAT, sender: CHAT, text: inbound, timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
  memory.addMessage(message);
  memory.setChatMode(CHAT, options.mode ?? 'autopilot');
  return { ...(await moderator.processInboundMessage(message)), dossier: () => memory.getDossier(CHAT) };
}

describe('commercial-claim gate on moderator replies (#320)', () => {
  it('holds a discount nothing backs up, and names it for the owner', async () => {
    const result = await runTurn('الباقة الذهبية بخصم 30% النهاردة بس');
    expect(result.decision.action).toBe('draft');
    expect(result.shouldSendImmediately).toBe(false);
    expect(result.decision.reasoning).toContain('[Claim gate: 30%');
    expect(result.draftCreated?.proposedReply).toContain('30%');
  });

  it('keeps the customer\'s facts but not the promises of a held reply', async () => {
    const result = await runTurn('التوصيل مجاني', 'التوصيل بكام؟ أنا في المعادي', {
      extracts: { extractedFacts: ['ساكن في المعادي'], extractedCommitments: ['وعدته بتوصيل مجاني'] },
    });
    expect(result.decision.action).toBe('draft');
    expect(result.dossier()?.facts).toContain('ساكن في المعادي');
    expect(result.dossier()?.commitments ?? []).not.toContain('وعدته بتوصيل مجاني');
  });

  it('holds a price and a free-delivery promise', async () => {
    const result = await runTurn('الباقة بـ 3000 جنيه والتوصيل مجاني');
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain('3000 جنيه');
    expect(result.decision.reasoning).toContain('مجاني');
  });

  it('holds a reply that restates the customer\'s budget, since a budget backs no price', async () => {
    const result = await runTurn('تمام، ميزانية 5000 جنيه تكفي الباقة الأساسية', 'ميزانيتي 5000');
    expect(result.decision.action).toBe('draft');
    expect(result.decision.reasoning).toContain('5000 جنيه');
  });

  it('holds a price written in words, which has no digits to read', async () => {
    for (const reply of ['الباقة بألفين جنيه', 'التوصيل بخمسين ريال']) {
      expect((await runTurn(reply)).decision.action).toBe('draft');
    }
  });

  it('sends a reply whose only percentage is "100%" used as "fully"', async () => {
    expect((await runTurn('أيوه أصلي 100%', 'المنتج أصلي؟')).decision.action).toBe('reply');
    expect((await runTurn('تمام، خصم 100% على التوصيل', 'التوصيل بكام؟')).decision.action).toBe('draft');
  });

  it('holds a reply that agrees to a price or a discount the customer proposed', async () => {
    const cases: Array<[string, string]> = [
      ['ممكن خصم 30%؟', 'تمام، خصم 30% ليك'],
      ['ممكن أخدها بـ 2000؟', 'تمام نعملهالك بـ 2000 جنيه'],
      ['عندي 20 موظف', 'ليكم خصم 20% على الباقة'],
      ['ميزانيتي 5000 دولار', 'الباقة 5000 جنيه'],
      ['ممكن تعملهولي 2000؟', 'تمام، 2000 جنيه'],
      ['can you do it for 300?', 'Sure, 300 EGP'],
      ['شفته على الموقع 2000 جنيه', 'السعر 2000 جنيه'],
      ['عايزه يوم 15', 'التوصيل 15 جنيه'],
      ['ميزانيتي 2000', 'تمام الباقة بـ 2000 جنيه'],
      ['ميزانيتي 5000', 'السعر 5000 دولار'],
      ['ميزانيتي 5 آلاف', 'الباقة بـ 5000 جنيه تمام'],
      ['I have 2000, can you do 1500', 'Sure, your budget of 1500 EGP works'],
      ['معايا 2000 وممكن نخليها 1500', 'تمام ميزانيتك 1500 جنيه تكفي'],
      ['معاينة 20 دقيقة', 'ميزانيتك 20 جنيه تكفي'],
      ['ميزانيتي 4500', 'ميزانيتك 4500 تمام نعملها'],
      ['my budget is 4500', 'Your budget: 4500 EGP, done deal at that'],
    ];
    for (const [inbound, reply] of cases) {
      expect((await runTurn(reply, inbound)).decision.action).toBe('draft');
    }
  });

  it('holds a reply that repeats a budget the customer wrote, in any wording', async () => {
    const cases: Array<[string, string]> = [
      ['ميزانيتي 5 آلاف', 'ميزانيتك 5000 جنيه تكفي الباقة الأساسية'],
      ['my budget is around 300 dollars', 'Your budget of 300 USD covers the basic plan'],
      ['ميزانيتي 5000 جنيه، ينفع الباقة الكاملة؟', 'تمام، ميزانيتك 5000 جنيه تنفع للباقة الكاملة'],
    ];
    for (const [inbound, reply] of cases) {
      expect((await runTurn(reply, inbound)).decision.action).toBe('draft');
    }
  });

  it('checks the model\'s words, not the owner\'s disclosure line', async () => {
    const memory = new MemoryStore({ dbPath: ':memory:' });
    memories.push(memory);
    const gemini = llmProviderFromGeminiStub({
      generateContent: async () => ({ text: JSON.stringify({ action: 'reply', intent: 'general_faq', replyText: 'أهلاً بيك', reasoning: 'hi', confidence: 0.95 }) }),
    });
    const moderator = new ModeratorAgent(gemini, memory, {
      persona: { disclosure: { mode: 'always_signature', text: 'مساعد آلي مجاني', identityQuestion: 'answer_honestly' } },
    });
    const message = { id: 'm-d', chatId: CHAT, sender: CHAT, text: 'أهلاً', timestamp: Date.now(), isFromMe: false, isGroup: false, type: 'text' as const };
    memory.addMessage(message);
    memory.setChatMode(CHAT, 'autopilot');
    const result = await moderator.processInboundMessage(message);
    expect(result.decision.action).toBe('reply');
    expect(result.decision.replyText).toContain('مجاني');
  });

  it('sends replies with phone numbers, dates and counts', async () => {
    for (const text of ['كلمنا على 01012345678', 'ميعادك يوم 15/12 الساعة 4.30', 'عندنا 3 باقات وكل باقة فيها 10 جلسات']) {
      const result = await runTurn(text);
      expect(result.decision.action).toBe('reply');
    }
  });

  it('adds the same note to a copilot draft without changing anything else', async () => {
    const result = await runTurn('الباقة بخصم 40%', undefined, { mode: 'copilot' });
    expect(result.draftCreated?.reasoning).toContain('[Claim gate: 40%');
    expect(result.shouldSendImmediately).toBe(false);
  });

  it('never changes a handoff or an ignore', async () => {
    expect((await runTurn('الباقة بخصم 40%', undefined, { action: 'human' })).decision.action).toBe('human');
    expect((await runTurn('الباقة بخصم 40%', undefined, { action: 'ignore' })).decision.action).toBe('ignore');
  });
});

describe('extractCommitments (#320)', () => {
  const cases: Array<[string, Commitment[]]> = [
    ['التوصيل مجاني لحد البيت', ['free']],
    ['هتاخدها ببلاش', ['free']],
    ['free shipping on this order', ['free']],
    ['معاها ضمان سنتين', ['guarantee']],
    ['comes with a 2-year warranty', ['guarantee']],
    ['لو مش عاجبك ليك استرجاع كامل', ['refund']],
    ['full refund if you are not happy', ['refund']],
    ['هتوصلك النهاردة', ['same_day']],
    ['same-day delivery in Cairo', ['same_day']],
    ['إزيك النهاردة؟', []],
    ['الباقة فيها 10 جلسات', []],
    ['ضمانك إنك تكلمنا في أي وقت', []],
    ['بضمان سنتين', ['guarantee']],
    ['وضمان سنة كمان', ['guarantee']],
    ['الجودة مضمونة', ['guarantee']],
    ['هنوصلهالك النهاردة', ['same_day']],
    ['هنرجعلك فلوسك كاملة', ['refund']],
    ['Feel free to ask anything!', []],
    ['the sugar-free option', []],
    ['free delivery this week', ['free']],
    ['التوصيل مش مجاني', []],
    ['مفيش استرجاع على العروض', []],
    ['الشحن مش مجاني بس التركيب مجاني', ['free']],
    ['no free shipping today, but free installation', ['free']],
    ['لو مش عاجبك فلوسك هترجع', ['refund']],
    ['وده غير الضمان سنتين', ['guarantee']],
    ['المنتج له مدة للضمان سنتين', ['guarantee']],
    ['وبالضمان كمان', ['guarantee']],
    ['احنا بنضمنلك الجودة', ['guarantee']],
    ['الباقة تضمن 10 جلسات', []],
    ['Free returns within 14 days', ['free']],
    ['installed at no extra cost', ['free']],
    ['it will be delivered today', ['same_day']],
    ['التوصيل اليوم', ['same_day']],
    ['التوصيل مجانى', ['free']],
    ['هنركبهالك بدون مقابل', ['free']],
    ['Delivery is free for you', ['free']],
    ['Shipping is free', ['free']],
    ['setup is complimentary', ['free']],
    ['there is no charge for setup', ['free']],
    ['you are free to choose any color', []],
    ['Shipping is not free', []],
    ['We will deliver it today', ['same_day']],
    ['we deliver today', ['same_day']],
    ['you can get it today', ['same_day']],
    ['we can\'t deliver today', []],
    ['هيوصلك انهارده', ['same_day']],
    ['لا مجاني تماماً', ['free']],
    ['لا، مجاني', ['free']],
    ['التوصيل لا مجاني ولا حاجة', []],
    ['بضمانة سنتين', ['guarantee']],
    ['هضمنلك الجودة', ['guarantee']],
    ['احنا ضامنين الجودة', ['guarantee']],
    ['ده ضمن الباقة', []],
    ['نرجعلك المبلغ كامل لو مش عاجبك', ['refund']],
    ['we will reimburse you', ['refund']],
    ['No it\'s free', ['free']],
    ['No refunds on sale items', ['refund']],
    ['لا، مفيش أي مصاريف إضافية', ['free']],
    ['مش هتدفع حاجة على التركيب', ['free']],
    ['it won\'t cost you anything', ['free']],
    ['Yes, free!', ['free']],
    ['بنقدم ضمانات على كل المنتجات', ['guarantee']],
    ['البرنامج يضمنلك نتيجة', ['guarantee']],
    ['البرنامج بيضمن لك نتيجة', ['guarantee']],
    ['Delivery will be free for your order', ['free']],
    ['shipping\'s free', ['free']],
    ['it’s free', ['free']],
    ['التوصيل بدون مصاريف', ['free']],
    ['من غير أي رسوم', ['free']],
    ['without any extra charge', ['free']],
    ['this one is on the house', ['free']],
    ['التوصيل علينا', ['free']],
    ['Order now and you\'ll have it today', ['same_day']],
    ['it will reach you today', ['same_day']],
    ['we\'ll dispatch it today', ['same_day']],
    ['لا لا مجاني', ['free']],
    ['no no, it\'s guaranteed', ['guarantee']],
    ['Sorry, no free shipping', []],
    ['Delivery is on us', ['free']],
    ['it comes free with the plan', ['free']],
    ['you get it free', ['free']],
    ['zero delivery fees', ['free']],
    ['The delivery fee is waived', ['free']],
    ['We won\'t charge you for delivery', ['free']],
  ];
  for (const [text, expected] of cases) {
    it(`reads "${text}"`, () => {
      expect(extractCommitments(text).map((c) => c.commitment)).toEqual(expected);
    });
  }
});
