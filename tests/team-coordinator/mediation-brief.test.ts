import { describe, expect, it } from 'bun:test';
import {
  briefOptions, parseMediationBrief, renderBriefNotice, type MediationBrief,
} from '../../src/agent/team-coordinator/executive/mediation-brief';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';

const brief = (overrides: Partial<MediationBrief> = {}): MediationBrief => ({
  agreements: ['الموعد النهائي يوم الخميس', 'الميزانية ثابتة'],
  coreDisagreement: 'الطرف الثاني مش عارف مين المسؤول عن تجهيز الأرقام',
  sideA: { needs: 'الأرقام النهائية', constraint: 'مايقدرش يبعت العرض من غيرها' },
  sideB: { needs: 'تأكيد الأولوية', constraint: 'مشغول بمشروع تاني النهاردة' },
  middleOption: { action: 'تجهيز الأرقام في نص يوم', owner: 'سارة', by: 'بكرة الصبح' },
  confidence: 'medium',
  ...overrides,
});

describe('#295 the mediation brief', () => {
  it('is discarded when there is no concrete disagreement, however well-formed the rest is', () => {
    expect(parseMediationBrief({ agreements: ['x'], sideA: { needs: 'a', constraint: 'b' } })).toBeNull();
    expect(parseMediationBrief({ coreDisagreement: '   ', sideA: { needs: 'a', constraint: 'b' } })).toBeNull();
    expect(parseMediationBrief({ coreDisagreement: 'deadlock' })).toBeNull();
    expect(parseMediationBrief('not an object')).toBeNull();
    expect(parseMediationBrief(null)).toBeNull();
  });

  it('reads a full brief, keeps sideB null until the other side is asked, and drops a half middle option', () => {
    const full = parseMediationBrief({
      agreements: ['a', 'b', 'c', 'd', 'e'], coreDisagreement: 'the real blocker',
      sideA: { needs: 'n', constraint: 'c' }, sideB: null,
      middleOption: { action: 'act', owner: 'sam' }, confidence: 'high',
    });
    expect(full?.agreements.length).toBe(4);
    expect(full?.sideB).toBeNull();
    expect(full?.middleOption).toBeNull();
    expect(full?.confidence).toBe('high');
  });

  it('builds the CEO notice from the three parts, and says plainly when the other side has not been asked', () => {
    const text = renderBriefNotice(brief(), 'توقف بين سارة وقسورة');
    expect(text).toContain('المتفق عليه');
    expect(text).toContain('جوهر الخلاف');
    expect(text).toContain('حل وسط');
    const withoutB = renderBriefNotice(brief({ sideB: null, middleOption: null }), 'توقف');
    expect(withoutB).toContain('لم يُسأل بعد');
  });

  it('derives the two alternatives from the brief instead of hard-coding them', () => {
    const withMiddle = briefOptions(brief(), 'قسورة');
    expect(withMiddle.optionA).toContain('تجهيز الأرقام');
    const withoutB = briefOptions(brief({ sideB: null, middleOption: null }), 'قسورة');
    expect(withoutB.optionB).toContain('قسورة');
    expect(withoutB.optionA).toContain('الطرف الثاني مش عارف');
  });

  it('records the brief once per conflict and keeps it across a reopen', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const conflict = store.createConflict({ threadChatId: 'a@s.whatsapp.net', peerChatId: null, summary: 'deadlock', status: 'escalated_to_ceo' });
      const saved = store.setConflictBrief(conflict.id, brief());
      expect(saved?.brief?.coreDisagreement).toContain('مين المسؤول');
      // A later pass must not quietly replace the evidence the proposal was built from.
      store.setConflictBrief(conflict.id, brief({ coreDisagreement: 'something else entirely' }));
      expect(store.getConflict(conflict.id)?.brief?.coreDisagreement).toContain('مين المسؤول');
    } finally {
      store.close();
    }
  });

  it('leaves a conflict opened before the brief column as it was', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const conflict = store.createConflict({ threadChatId: 'b@s.whatsapp.net', peerChatId: null, summary: 'deadlock', status: 'open' });
      expect(store.getConflict(conflict.id)?.brief ?? null).toBeNull();
    } finally {
      store.close();
    }
  });
});
