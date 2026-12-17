import { describe, expect, it } from 'bun:test';
import {
  prepareAdvisoryBrief, parseMediationBrief, renderBriefNotice, type MediationBrief,
} from '../../src/agent/team-coordinator/executive/mediation-brief';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../src/persistence/sqlite/datastore';
import { readSchemaVersions } from '../../src/persistence/sqlite/migrations';
import { dataFilePath } from '../../src/persistence/sqlite/data-files';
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

  it('marks suggestions as advisory and does not claim peer B was consulted', () => {
    const stored = prepareAdvisoryBrief(brief());
    if (!stored) throw new Error('Expected a valid brief');
    expect(stored.sideB).toBeNull();
    expect(stored.agreements).toEqual([]);
    const text = renderBriefNotice(stored);
    expect(text).toContain('ملاحظات مبدئية للمراجعة');
    expect(text).toContain('اقتراح للمراجعة');
    expect(text).toContain('لا توجد إفادة مؤكدة');
    expect(text).not.toContain('مشغول بمشروع تاني النهاردة');
  });

  it('omits an advisory carrying contact details or links', () => {
    expect(prepareAdvisoryBrief(brief({ coreDisagreement: 'Contact x@example.test' }))).toBeNull();
    expect(prepareAdvisoryBrief(brief({ coreDisagreement: 'Private link https://example.test/notes' }))).toBeNull();
  });

  it('records the brief once per conflict and keeps it across a reopen', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const conflict = store.createConflict({ threadChatId: 'a@s.whatsapp.net', peerChatId: null, summary: 'deadlock', status: 'escalated_to_ceo' });
      const saved = store.setConflictBrief(conflict.id, brief());
      expect(saved?.coreDisagreement).toContain('مين المسؤول');
      // A later pass must not quietly replace the evidence the proposal was built from.
      store.setConflictBrief(conflict.id, brief({ coreDisagreement: 'something else entirely' }));
      expect(store.getConflictBrief(conflict.id)?.coreDisagreement).toContain('مين المسؤول');
      expect(store.getConflict(conflict.id)).not.toHaveProperty('brief');
      expect(store.listConflicts()[0]).not.toHaveProperty('brief');
    } finally {
      store.close();
    }
  });

  it('upgrades a version 11 file without altering the conflict or the existing contract', () => {
    const folder = mkdtempSync(join(tmpdir(), 'legacy-mediation-'));
    try {
      const first = new CeoExecutiveSettingsStore(folder);
      const conflict = first.createConflict({ threadChatId: 'b@s.whatsapp.net', peerChatId: null, summary: 'deadlock', status: 'open' }, 1000);
      const task = first.createFollowUpTask({ chatId: 'b@s.whatsapp.net', taskSummary: 'deck', ceoChatId: 'ceo@s.whatsapp.net' });
      first.setDelegationContract(task.id, {
        deliverable: 'deck PDF', doneWhen: ['all slides filled'], dueAt: null, authority: 'needs_ceo_approval',
        scopeNotes: null, checkInEveryMinutes: null, verifier: 'ceo', criticality: 'normal', revision: 1,
      });
      first.close();
      const path = dataFilePath('executive', folder);
      const legacy = openDatabase(path);
      try {
        legacy.exec(`
          ALTER TABLE team_conflicts DROP COLUMN brief_stage;
          ALTER TABLE team_conflicts DROP COLUMN brief_json;
          ALTER TABLE ceo_pending_commands DROP COLUMN contract_json;
          ALTER TABLE ceo_followup_threads DROP COLUMN completion_claim_revision;
          -- A file from before the brief migration has no row at or above 12, and the runner works
          -- from the highest version, so leaving a higher one behind would mean 12 never runs again.
          DELETE FROM schema_migrations WHERE store='executive' AND version >= 12;
        `);
      } finally {
        legacy.close();
      }
      const upgraded = new CeoExecutiveSettingsStore(folder);
      try {
        expect(upgraded.getConflict(conflict.id)).toEqual(conflict);
        expect(upgraded.getConflictBrief(conflict.id)).toBeNull();
        expect(upgraded.getFollowUpThread(task.id)?.contract?.deliverable).toBe('deck PDF');
        const current = openDatabase(path);
        try {
          // The version only moves forward; what this proves is that the brief migration ran.
          expect(readSchemaVersions(current).find((entry) => entry.store === 'executive')?.version ?? 0).toBeGreaterThanOrEqual(12);
        } finally {
          current.close();
        }
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
