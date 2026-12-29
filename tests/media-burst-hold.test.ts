import { describe, expect, it } from 'bun:test';
import { BurstAccumulator, MEDIA_BURST_HOLD_MS, isUncaptionedMedia, mediaBurstHoldMs, type FusedBurst } from '../src/domain/burst-accumulator';
import type { ChatMessage } from '../src/domain/types';

const CHAT = '201000000055@s.whatsapp.net';
let seq = 0;

function message(type: ChatMessage['type'], text: string): ChatMessage {
  seq += 1;
  return { id: `m${seq}`, chatId: CHAT, sender: CHAT, text, timestamp: Date.now() + seq, isFromMe: false, type };
}
const photo = () => message('image', '📷 [صورة]');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function accumulator(mediaHoldMs: number, maxBurstMessages = 6) {
  const bursts: FusedBurst[] = [];
  const acc = new BurstAccumulator({ windowMs: 30, mediaHoldMs, maxBurstMessages, onBurst: (burst) => { bursts.push(burst); } });
  return { acc, bursts };
}

describe('media burst hold (#959)', () => {
  it('turns three uncaptioned photos and the caption after them into one turn, in order', async () => {
    const { acc, bursts } = accumulator(400);
    const sent = [photo(), photo(), photo(), message('text', 'دي الكنبة اللي وصلت مكسورة')];
    for (const item of sent.slice(0, 3)) { acc.push(item); await sleep(60); }
    acc.push(sent[3] ?? photo());
    await sleep(90);
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.messages.map((entry) => entry.id)).toEqual(sent.map((entry) => entry.id));
    acc.destroy();
  });

  it('does not hold a photo that already has a caption', async () => {
    const { acc, bursts } = accumulator(400);
    acc.push(message('image', '📷 عايز ده بس باللون الأسود'));
    await sleep(90);
    expect(bursts).toHaveLength(1);
    acc.destroy();
  });

  it('flushes a media-only burst as one turn when the hold runs out, never dropping it', async () => {
    const { acc, bursts } = accumulator(200);
    acc.push(photo());
    acc.push(message('document', '📄 [ملف: invoice.pdf]'));
    await sleep(100);
    expect(bursts).toHaveLength(0);
    await sleep(200);
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.messages).toHaveLength(2);
    acc.destroy();
  });

  it('flushes at once when the buffer reaches its cap', async () => {
    const { acc, bursts } = accumulator(5_000, 3);
    acc.push(photo()); acc.push(photo()); acc.push(photo());
    await sleep(10);
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.messages).toHaveLength(3);
    acc.destroy();
  });

  it('keeps today\'s window for every message with the hold off', async () => {
    const { acc, bursts } = accumulator(0);
    acc.push(photo());
    await sleep(60);
    acc.push(photo());
    await sleep(60);
    expect(bursts).toHaveLength(2);
    acc.destroy();
  });

  it('keeps the hold to one deadline from the first photo, however many follow', async () => {
    const { acc, bursts } = accumulator(200);
    acc.push(photo());
    await sleep(120);
    acc.push(photo());
    await sleep(120);
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.messages).toHaveLength(2);
    acc.destroy();
  });

  it('tells uncaptioned media from media with words, and reads the flag', () => {
    expect(isUncaptionedMedia({ type: 'image', text: '📷 [صورة]' })).toBe(true);
    expect(isUncaptionedMedia({ type: 'video', text: '🎥 [فيديو]' })).toBe(true);
    expect(isUncaptionedMedia({ type: 'document', text: '📄 [ملف: invoice.pdf]' })).toBe(true);
    expect(isUncaptionedMedia({ type: 'document', text: '📄 [ملف: invoice[1].pdf]' })).toBe(true);
    expect(isUncaptionedMedia({ type: 'sticker', text: '🏷️ [ملصق]' })).toBe(true);
    expect(isUncaptionedMedia({ type: 'image', text: '📷 السعر كام؟' })).toBe(false);
    expect(isUncaptionedMedia({ type: 'image', text: '📷 [urgent: inspect damage]' })).toBe(false);
    expect(isUncaptionedMedia({ type: 'video', text: '📷 [صورة]' })).toBe(false);
    expect(isUncaptionedMedia({ type: 'text', text: 'تمام' })).toBe(false);
    expect(isUncaptionedMedia({ type: 'audio', text: '' })).toBe(false);
    expect(mediaBurstHoldMs({})).toBe(0);
    expect(mediaBurstHoldMs({ WA_MEDIA_BURST_COALESCING: '0' })).toBe(0);
    expect(mediaBurstHoldMs({ WA_MEDIA_BURST_COALESCING: '1' })).toBe(MEDIA_BURST_HOLD_MS);
  });
});
