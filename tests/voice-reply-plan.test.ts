import { describe, expect, it } from 'bun:test';
import { MIRROR_VOICE_MAX_CHARS, planVoiceReply, recordingIndicatorMs, splitVoiceCompanion } from '../src/domain/voice-reply-plan';

describe('voice companion text (#1040)', () => {
  it('moves a link out of the spoken text', () => {
    expect(splitVoiceCompanion('تقدر تحجز من هنا https://example.com/book وهنستناك')).toEqual({
      spoken: 'تقدر تحجز من هنا وهنستناك', companion: 'https://example.com/book'
    });
  });

  it('moves a grouped phone number and keeps the sentence punctuation', () => {
    expect(splitVoiceCompanion('كلمنا على 010 1234 5678، وإحنا موجودين')).toEqual({
      spoken: 'كلمنا على، وإحنا موجودين', companion: '010 1234 5678'
    });
  });

  it('moves emails and order codes, once each', () => {
    const split = splitVoiceCompanion('Your order ORD-2024118833 is ready. Email help@example.com or ORD-2024118833.');
    expect(split.companion).toBe('ORD-2024118833\nhelp@example.com');
    expect(split.spoken).toBe('Your order is ready. Email or.');
  });

  it('keeps prices, times and short numbers in the spoken text', () => {
    const text = 'السعر 350 جنيه والموعد 10:30 يوم 12';
    expect(splitVoiceCompanion(text)).toEqual({ spoken: text, companion: '' });
  });

  it('reads Arabic-Indic digits as digits', () => {
    expect(splitVoiceCompanion('رقمنا ٠١٠١٢٣٤٥٦٧٨').companion).toBe('٠١٠١٢٣٤٥٦٧٨');
  });

  it('stays fast on a long input with no spaces', () => {
    const started = performance.now();
    splitVoiceCompanion('a@'.repeat(50_000));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('voice reply plan (#1040)', () => {
  const base = { modelChoseVoice: false, mode: 'mirror' as const, customerSentVoice: true, isGroup: false, replyText: 'أهلاً بيك، الطلب جاهز', hasStructuredPayload: false };

  it('mirrors a customer voice note when the owner chose mirror', () => {
    expect(planVoiceReply(base)?.reason).toBe('mirror');
  });

  it('keeps text when the owner left the default', () => {
    expect(planVoiceReply({ ...base, mode: 'when_asked' })).toBeUndefined();
    expect(planVoiceReply({ ...base, mode: undefined })).toBeUndefined();
  });

  it('does not mirror in groups, for structured replies or long replies', () => {
    expect(planVoiceReply({ ...base, isGroup: true })).toBeUndefined();
    expect(planVoiceReply({ ...base, hasStructuredPayload: true })).toBeUndefined();
    expect(planVoiceReply({ ...base, replyText: 'ا'.repeat(MIRROR_VOICE_MAX_CHARS + 1) })).toBeUndefined();
  });

  it('keeps a model voice choice whatever the mode, with its companion text', () => {
    const plan = planVoiceReply({ ...base, modelChoseVoice: true, mode: 'when_asked', customerSentVoice: false, replyText: 'ده اللينك https://example.com' });
    expect(plan).toEqual({ spoken: 'ده اللينك', companion: 'https://example.com', reason: 'asked' });
  });

  it('sends text when nothing is left to say aloud', () => {
    expect(planVoiceReply({ ...base, modelChoseVoice: true, replyText: 'https://example.com' })).toBeUndefined();
  });
});

describe('recording indicator length (#1040)', () => {
  it('follows the voice note length within its bounds', () => {
    expect(recordingIndicatorMs(undefined)).toBe(2_500);
    expect(recordingIndicatorMs(2)).toBe(2_500);
    expect(recordingIndicatorMs(10)).toBe(6_000);
    expect(recordingIndicatorMs(60)).toBe(8_000);
  });
});
