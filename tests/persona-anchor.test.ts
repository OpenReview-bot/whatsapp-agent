import { describe, expect, it } from 'bun:test';
import { compilePersonaAnchor, computeStyleMetrics } from '../src/ai/persona-anchor';

// #324: the anchor is a short behavioural reminder compiled from the saved persona, and the metrics are
// the measurement that goes with it.

const base = { language: 'ar-EG', tone: 'طبيعي وبشوش', maxWords: 30, maxBubbles: 2 };

describe('persona anchor (#324)', () => {
  it('states dialect, length and register in a few lines', () => {
    const anchor = compilePersonaAnchor(base);
    expect(anchor).toContain('مصري');
    expect(anchor).toContain('30 كلمة بالكتير');
    expect(anchor).toContain('2 فقاعة');
    expect(anchor).toContain('عزيزي العميل');
    expect(anchor.split('\n')).toHaveLength(4);
  });

  it('stays short enough to sit in the prompt every turn', () => {
    for (const language of ['ar-EG', 'ar-SA', 'ar', 'en']) {
      const anchor = compilePersonaAnchor({ ...base, language });
      expect(anchor.length).toBeLessThan(600);
    }
  });

  it('is written in the preset it describes', () => {
    expect(compilePersonaAnchor({ ...base, language: 'en' })).toContain('plain WhatsApp English');
    expect(compilePersonaAnchor({ ...base, language: 'ar-SA' })).toContain('خليجي');
    expect(compilePersonaAnchor({ ...base, language: 'ar' })).toContain('فصيح');
  });

  it('falls back to MSA for a language with no preset', () => {
    expect(compilePersonaAnchor({ ...base, language: 'fr' })).toContain('فصيح');
  });

  it('is deterministic, so a snapshot can pin it', () => {
    expect(compilePersonaAnchor(base)).toBe(compilePersonaAnchor(base));
  });
});

describe('style metrics (#324)', () => {
  it('counts words, characters and the dialect markers of the preset', () => {
    const metrics = computeStyleMetrics('عايز أعرف السعر دلوقتي', 'ar-EG');
    expect(metrics.words).toBe(4);
    expect(metrics.dialectMarkers).toEqual(['عايز', 'دلوقتي']);
  });

  it('reports the markers of another preset as absent rather than wrong', () => {
    expect(computeStyleMetrics('أبغى أعرف السعر الحين', 'ar-SA').dialectMarkers).toEqual(['أبغى', 'الحين']);
    expect(computeStyleMetrics('أبغى أعرف السعر الحين', 'ar-EG').dialectMarkers).toEqual([]);
  });

  it('flags a formal opener in Arabic and in English', () => {
    expect(computeStyleMetrics('عزيزي العميل، الباقة متاحة', 'ar-EG').formalOpeners).toEqual(['عزيزي العميل']);
    expect(computeStyleMetrics('Dear customer, the plan is available', 'en').formalOpeners).toEqual(['Dear customer']);
    expect(computeStyleMetrics('الباقة متاحة يا فندم', 'ar-EG').formalOpeners).toEqual([]);
  });

  it('measures a clean reply without inventing a slip', () => {
    const metrics = computeStyleMetrics('الباقة 5000 جنيه، تحب أبعتلك التفاصيل؟', 'ar-EG');
    expect(metrics.formalOpeners).toEqual([]);
    expect(metrics.words).toBeGreaterThan(0);
  });
});
