import { describe, expect, it } from 'bun:test';
import { decodeAssistantSettings } from '../src/domain/assistant-settings';
import { resolveVoiceStyleHint, splitLongVoiceReply } from '../src/domain/voice-style-and-cap';

describe('voice dialect style & long voice summary cap (#1040 items 11 & 12)', () => {
  it('prefers explicit style override over dialect preset default', () => {
    expect(resolveVoiceStyleHint('ar-EG', 'Warm, calm studio tone')).toBe('Warm, calm studio tone');
    expect(resolveVoiceStyleHint('ar-EG', '   ')).toContain('المصرية');
  });

  it('derives default TTS style hint from known persona dialects and returns empty for unknown', () => {
    expect(resolveVoiceStyleHint('ar-EG')).toContain('المصرية');
    expect(resolveVoiceStyleHint('ar-SA')).toContain('الخليجية');
    expect(resolveVoiceStyleHint('ar')).toContain('الفصحى');
    expect(resolveVoiceStyleHint('en')).toContain('English');
    expect(resolveVoiceStyleHint('xx-CUSTOM')).toBe('');
  });

  it('passes short replies through untouched with truncated=false', () => {
    const short = 'أهلاً بك، الطلب جاهز للشحن بكرة الصبح.';
    expect(splitLongVoiceReply(short, 200)).toEqual({
      spokenSummary: short,
      companionText: '',
      truncated: false,
    });
  });

  it('splits long replies at a sentence boundary into spoken summary + full companion text', () => {
    const long =
      'أهلاً بحضرتك وشكراً على سؤالك عن الباقات المتاحة لدينا هذا الشهر. الباقة الأساسية مناسبة للفرق الصغيرة وتشمل الدعم الكامل على واتساب مع إعداد مجاني للربط الأولي وتدريب سريع للفريق في نفس اليوم. ' +
      'أما الباقة المتقدمة فتشمل إدارة عدة أرقام وتكامل كامل مع المتجر الإلكتروني والتقارير اليومية والتنبيهات الفورية لكل طلب جديد.';
    const split = splitLongVoiceReply(long, 150);
    expect(split.truncated).toBe(true);
    expect(split.spokenSummary.length).toBeLessThanOrEqual(150);
    expect(split.companionText).toBe(long);
    expect(split.spokenSummary.endsWith('.')).toBe(true);
  });

  it('validates voiceSummaryMaxChars bounds in decodeAssistantSettings', () => {
    expect(decodeAssistantSettings({ persona: { voiceSummaryMaxChars: 450 } })).toEqual({
      persona: { voiceSummaryMaxChars: 450 },
    });
    expect(decodeAssistantSettings({ persona: { voiceSummaryMaxChars: 50 } })).toBeNull();
    expect(decodeAssistantSettings({ persona: { voiceSummaryMaxChars: 5000 } })).toBeNull();
  });
});
