import { afterEach, expect, it } from 'bun:test';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';

const chatId = '201111111111@s.whatsapp.net';
const stores: MemoryStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(proposedReply: string, fail?: (text: string) => boolean) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memory);
  memory.saveDraft({
    id: 'draft-1', chatId, incomingMessageId: 'inbound-1', incomingText: 'عايز أعرف الأسعار',
    proposedReply, reasoning: 'test', confidence: 0.9, status: 'pending', createdAt: Date.now()
  });
  const sent: Array<{ text: string; quoted?: string }> = [];
  const voice: string[] = [];
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async (_to, text, options) => {
      if (fail?.(text)) throw Object.assign(new Error('rejected'), { notSent: true });
      sent.push({ text, quoted: options?.replyToMessageId });
      return { messageId: `native-${sent.length}` };
    },
    prepareVoice: async (text) => { voice.push(text); return Buffer.from('OggS'); },
    sendVoice: async () => ({ messageId: 'native-voice' }),
  });
  return { memory, service, sent, voice };
}

it('sends an approved draft with ||| as separate WhatsApp bubbles, in order, quoting only the first', async () => {
  const { memory, service, sent } = setup('أهلاً يا فندم ||| الباقة الأساسية تبدأ من الكتالوج ||| تحب أبعتلك التفاصيل؟');
  const approved = await service.approveDraft('draft-1');
  expect(approved.created).toBe(true);
  expect(sent.map((bubble) => bubble.text)).toEqual(['أهلاً يا فندم', 'الباقة الأساسية تبدأ من الكتالوج', 'تحب أبعتلك التفاصيل؟']);
  expect(sent.map((bubble) => bubble.quoted)).toEqual(['inbound-1', undefined, undefined]);
  expect(sent.some((bubble) => bubble.text.includes('|||'))).toBe(false);
  expect(memory.getDraft('draft-1')?.status).toBe('sent');
  expect(memory.getSendLedger().draftOutcome('draft-1')).toBe('sent');
  // A repeated approval replays the claim and sends nothing more.
  expect((await service.approveDraft('draft-1')).created).toBe(false);
  expect(sent).toHaveLength(3);
});

it('keeps a short single-thought draft as one bubble', async () => {
  const { service, sent } = setup('تمام يا فندم');
  await service.approveDraft('draft-1');
  expect(sent.map((bubble) => bubble.text)).toEqual(['تمام يا فندم']);
});

it('splits the owner-edited text, not the original proposal', async () => {
  const { service, sent } = setup('رد أصلي');
  await service.approveDraft('draft-1', 'أول رسالة ||| تاني رسالة');
  expect(sent.map((bubble) => bubble.text)).toEqual(['أول رسالة', 'تاني رسالة']);
});

it('stops later bubbles when one is not sent and leaves it for the owner to retry', async () => {
  const { memory, service, sent } = setup('واحد ||| اتنين ||| تلاتة', (text) => text === 'اتنين');
  const approved = await service.approveDraft('draft-1');
  expect(sent.map((bubble) => bubble.text)).toEqual(['واحد']);
  expect(approved.result?.intent.text).toBe('اتنين');
  expect(['uncertain', 'failed', 'queued']).toContain(approved.result?.intent.state);
  // The customer got the first bubble, so the draft is answered; the stuck bubble is outstanding.
  expect(memory.getDraft('draft-1')?.status).toBe('sent');
  const outstanding = memory.getSendLedger().getOutstanding(chatId).map((intent) => intent.text);
  expect(outstanding).toContain('اتنين');
  expect(outstanding).toContain('تلاتة');
});

it('sends a voice approval as one recording of the whole reply', async () => {
  const { service, sent, voice } = setup('أهلاً ||| ده رد صوتي');
  await service.approveDraft('draft-1', undefined, 1, true);
  expect(sent).toHaveLength(0);
  expect(voice).toEqual(['أهلاً ||| ده رد صوتي']);
});
