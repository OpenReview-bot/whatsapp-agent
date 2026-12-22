import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import {
  claimStaleStageFor, detectPartialCompletion, isAutoAcceptEligible,
} from '../../src/agent/team-coordinator/executive/completion-verification';
import { classifyEmployeeReply } from '../../src/agent/team-coordinator/executive/reply-classifier';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CEO_PHONE = '+201092677269';
const CEO_CHAT = '201092677269@s.whatsapp.net';
const CLAIM = 'a1b2c3d4-a1b2-4c3d-8a1b-a1b2c3d4e5f6';
const EMPLOYEE_CHAT = '201111104875@s.whatsapp.net';
const HOUR = 60 * 60_000;

function makeMemoryDouble(messages: ChatMessage[] = []) {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  return {
    chats, drafts, dossiers, messages,
    getMessages: (chatId?: string) => (chatId ? messages.filter((m) => m.chatId === chatId) : messages),
    saveDraft: (d: AgentDraft) => { drafts.push(d); },
    getDraftOutcome: () => 'waiting' as const,
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (d: ContactDossier) => { dossiers.set(d.chatId, d); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
}

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1', chatId: EMPLOYEE_CHAT, sender: EMPLOYEE_CHAT, text: '', timestamp: Date.now(), isFromMe: false, type: 'text',
    ...overrides,
  };
}

function buildHandler(options: { intent?: string; now?: number; sent?: Array<{ chatId: string; text: string }> } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: CEO_PHONE, executionMode: 'direct' });
  const memory = makeMemoryDouble([]);
  const sent = options.sent ?? [];
  const handler = new CeoCommandHandler({
    store,
    memoryStore: memory,
    provider: llmProviderFromGeminiStub({
      generateContent: async () => ({
        text: JSON.stringify({
          intent: options.intent ?? 'done', etaMinutesFromNow: null, blockerReason: null,
          peerNameOrRole: null, ceoSummary: null, remainingWork: null,
        }),
      }),
    }),
    sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
    publishSse: () => {},
    now: () => options.now ?? 1_000_000,
  });
  return { store, memory, handler, sent };
}

function lowCriticalityContract() {
  return {
    deliverable: 'final report PDF', doneWhen: ['PDF in the shared folder'], dueAt: 2_000_000,
    authority: 'report_only' as const, scopeNotes: null, checkInEveryMinutes: null,
    verifier: 'ceo' as const, criticality: 'low' as const, revision: 1,
  };
}

describe('#305 remainder 1: the completion_claims audit record', () => {
  it('records a pending claim with evidence and revision when the employee says done', async () => {
    const { store, handler } = buildHandler();
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'تقرير الربع', ceoChatId: CEO_CHAT });
    store.setDelegationContract(thread.id, lowCriticalityContract(), 900_000);

    await handler.tryHandle(message({ id: 'emp1', text: 'خلصت المهمة' }));

    const after = store.getFollowUpThread(thread.id);
    const claim = after?.completionClaimRef ? store.getCompletionClaim(after.completionClaimRef) : null;
    expect(claim?.decision).toBe('pending');
    expect(claim?.threadId).toBe(thread.id);
    expect(claim?.messageId).toBe('emp1');
    expect(claim?.contractRevision).toBe(after?.completionClaimRevision ?? null);
    expect(claim?.criticality).toBe('low');
    expect(claim?.verifiedBy).toBeNull();
    expect(claim?.verifiedAt).toBeNull();
    store.close();
  });

  it('approval stamps verified_by and verified_at on the claim', async () => {
    const { store, handler } = buildHandler();
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
    store.updateFollowUpThreadState(thread.id, { state: 'awaiting_verification', completionClaimRef: CLAIM }, 900_000);
    store.recordCompletionClaim({
      ref: CLAIM, threadId: thread.id, chatId: EMPLOYEE_CHAT, taskKey: thread.taskKey, messageId: 'emp1',
      evidence: { files: [], links: [], messagesSinceStart: 1 }, contractRevision: null, criticality: 'normal',
    }, 900_000);

    await handler.tryHandle(message({ id: 'ceo1', chatId: CEO_CHAT, sender: CEO_CHAT, text: `/verify ${CLAIM} approve` }));

    const claim = store.getCompletionClaim(CLAIM);
    expect(claim?.decision).toBe('approved');
    expect(claim?.verifiedBy).toBe(CEO_CHAT);
    expect(claim?.verifiedAt).toBe(1_000_000);
    store.close();
  });

  it('rejection stamps the decision and the reason', async () => {
    const { store, handler } = buildHandler();
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
    store.updateFollowUpThreadState(thread.id, { state: 'awaiting_verification', completionClaimRef: CLAIM }, 900_000);
    store.recordCompletionClaim({
      ref: CLAIM, threadId: thread.id, chatId: EMPLOYEE_CHAT, taskKey: thread.taskKey, messageId: 'emp1',
      evidence: { files: [], links: [], messagesSinceStart: 1 }, contractRevision: null, criticality: 'normal',
    }, 900_000);

    await handler.tryHandle(message({ id: 'ceo2', chatId: CEO_CHAT, sender: CEO_CHAT, text: `/verify ${CLAIM} reject الأرقام ناقصة` }));

    const claim = store.getCompletionClaim(CLAIM);
    expect(claim?.decision).toBe('rejected');
    expect(claim?.reason).toBe('الأرقام ناقصة');
    expect(claim?.verifiedBy).toBe(CEO_CHAT);
    store.close();
  });

  it('a newer claim supersedes the older open one instead of erasing it', async () => {
    const { store, handler } = buildHandler();
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
    await handler.tryHandle(message({ id: 'emp1', text: 'Done' }));
    const firstRef = store.getFollowUpThread(thread.id)?.completionClaimRef;
    await handler.tryHandle(message({ id: 'emp2', text: 'Done, revised version' }));
    const secondRef = store.getFollowUpThread(thread.id)?.completionClaimRef;

    expect(firstRef).toBeDefined();
    expect(secondRef).toBeDefined();
    expect(secondRef).not.toBe(firstRef);
    expect(store.getCompletionClaim(firstRef ?? '')?.decision).toBe('superseded');
    expect(store.getCompletionClaim(secondRef ?? '')?.decision).toBe('pending');
    expect(store.listCompletionClaims(thread.id)).toHaveLength(2);
    store.close();
  });

  it('a manual owner completion leaves an approved audit row', () => {
    const { store } = buildHandler();
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
    store.recordManualCompletion(thread.id, 950_000);
    const claims = store.listCompletionClaims(thread.id);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.decision).toBe('approved');
    expect(claims[0]?.verifiedBy).toBe('owner');
    expect(claims[0]?.verifiedAt).toBe(950_000);
    store.close();
  });
});

describe('#305 remainder 4: partial completion is progress, not done', () => {
  it('detects partial phrases deterministically in English and Arabic', () => {
    expect(detectPartialCompletion('First part done, rest tomorrow')).toBe(true);
    expect(detectPartialCompletion('Almost finished')).toBe(true);
    expect(detectPartialCompletion('خلصت الجزء الأول')).toBe(true);
    expect(detectPartialCompletion('قربت أخلص')).toBe(true);
    expect(detectPartialCompletion('خلصت المهمة كلها')).toBe(false);
    expect(detectPartialCompletion('All done, report attached')).toBe(false);
  });

  it('the classifier contract carries a progress intent with the remaining work', async () => {
    const classified = await classifyEmployeeReply(
      llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ intent: 'progress', etaMinutesFromNow: null, blockerReason: null, peerNameOrRole: null, ceoSummary: 'First part done', remainingWork: 'the charts' }) }) }),
      { employeeLabel: 'Qaswara', taskSummary: 'Quarterly report', messageText: 'First part done', rosterNames: [], ceoLanguage: 'English' },
    );
    expect(classified.intent).toBe('progress');
    expect(classified.remainingWork).toBe('the charts');
  });

  it('a partial reply keeps the task active and opens no claim', async () => {
    const { store, handler } = buildHandler({ intent: 'progress' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });

    await handler.tryHandle(message({ id: 'emp1', text: 'First part done' }));

    const after = store.getFollowUpThread(thread.id);
    expect(after?.status).toBe('active');
    expect(after?.state).not.toBe('awaiting_verification');
    expect(after?.completionClaimRef).toBeNull();
    expect(after?.nextNudgeAt).not.toBeNull();
    expect(store.listCompletionClaims(thread.id)).toHaveLength(0);
    store.close();
  });

  it('a model "done" over partial words is demoted to progress', async () => {
    const { store, handler } = buildHandler({ intent: 'done' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });

    await handler.tryHandle(message({ id: 'emp1', text: 'خلصت الجزء الأول، الباقي بكرة' }));

    const after = store.getFollowUpThread(thread.id);
    expect(after?.state).not.toBe('awaiting_verification');
    expect(after?.completionClaimRef).toBeNull();
    store.close();
  });

  it('progress after a claim withdraws it and the next claim links the remainder', async () => {
    const { store, handler } = buildHandler({ intent: 'done' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
    await handler.tryHandle(message({ id: 'emp1', text: 'Done' }));
    const firstRef = store.getFollowUpThread(thread.id)?.completionClaimRef;
    expect(firstRef).toBeDefined();

    await handler.tryHandle(message({ id: 'emp2', text: 'Actually only the first part is done' }));
    const mid = store.getFollowUpThread(thread.id);
    expect(mid?.state).toBe('replied');
    expect(mid?.completionClaimRef).toBeNull();
    expect(store.getCompletionClaim(firstRef ?? '')?.decision).toBe('superseded');

    await handler.tryHandle(message({ id: 'emp3', text: 'Now everything is finished' }));
    const finalRef = store.getFollowUpThread(thread.id)?.completionClaimRef;
    expect(finalRef).toBeDefined();
    expect(store.getCompletionClaim(finalRef ?? '')?.remainderOfRef).toBe(firstRef ?? null);
    store.close();
  });
});

describe('#305 remainder 2: owner-configured auto-accept for low-criticality claims', () => {
  it('is off by default and eligibility needs low criticality, age, and a current revision', () => {
    const base = { claimedAt: 0, autoAcceptHours: 48, revisionCurrent: true };
    expect(isAutoAcceptEligible({ ...base, criticality: 'low', now: 48 * HOUR })).toBe(true);
    expect(isAutoAcceptEligible({ ...base, criticality: 'low', now: 48 * HOUR - 1 })).toBe(false);
    expect(isAutoAcceptEligible({ ...base, criticality: 'normal', now: 72 * HOUR })).toBe(false);
    expect(isAutoAcceptEligible({ ...base, criticality: 'high', now: 72 * HOUR })).toBe(false);
    expect(isAutoAcceptEligible({ ...base, criticality: 'low', now: 72 * HOUR, autoAcceptHours: null })).toBe(false);
    expect(isAutoAcceptEligible({ ...base, criticality: 'low', now: 72 * HOUR, revisionCurrent: false })).toBe(false);
  });

  it('the settings default keeps every claim waiting for the verifier', () => {
    const { store } = buildHandler();
    expect(store.getSettings().claimAutoAcceptHours).toBeNull();
    expect(() => store.updateSettings({ claimAutoAcceptHours: 0 })).toThrow();
    expect(() => store.updateSettings({ claimAutoAcceptHours: 721 })).toThrow();
    store.updateSettings({ claimAutoAcceptHours: 48 });
    expect(store.getSettings().claimAutoAcceptHours).toBe(48);
    store.updateSettings({ claimAutoAcceptHours: null });
    expect(store.getSettings().claimAutoAcceptHours).toBeNull();
    store.close();
  });

  it('auto-accepts a low-criticality claim after N hours and marks the digest', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, memory, handler } = buildHandler({ sent });
    // Quiet hours off: the claim sweep is quiet-hours-gated and digestAt derives from the wall clock.
    store.updateSettings({ claimAutoAcceptHours: 48, digestTimes: ['10:00'], timeZone: 'UTC', notifyPolicy: 'digest_only', messageLocale: 'en', quietStartHour: 0, quietEndHour: 0 }, 0);
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT }, 0);
    store.setDelegationContract(thread.id, lowCriticalityContract(), 0);
    await handler.tryHandle(message({ id: 'emp1', text: 'Done', timestamp: 1_000_000 }));
    const ref = store.getFollowUpThread(thread.id)?.completionClaimRef;
    expect(ref).toBeDefined();

    const claimedAt = store.getCompletionClaim(ref ?? '')?.claimedAt ?? 0;
    // The handler stamps claims with the wall clock, so advance past 48h to 10:00 UTC (outside quiet hours).
    const after48 = new Date(claimedAt + 49 * HOUR);
    const digestAt = Date.UTC(after48.getUTCFullYear(), after48.getUTCMonth(), after48.getUTCDate() + 1, 10, 0);
    store.updateSettings({ digestTimes: ['10:00'] }, digestAt);
    expect(digestAt).toBeGreaterThan(claimedAt + 48 * HOUR);
    const autopilot = new FollowUpAutopilot({
      store, memoryStore: memory,
      sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now: () => digestAt,
    });
    const result = await autopilot.tick(digestAt);

    expect(result.claimsAutoAccepted).toBe(1);
    const after = store.getFollowUpThread(thread.id);
    expect(after?.status).toBe('completed');
    expect(store.getCompletionClaim(ref ?? '')?.decision).toBe('auto_accepted');
    expect(store.getCompletionClaim(ref ?? '')?.verifiedBy).toBe('auto_accept');
    const digest = sent.filter((m) => m.chatId === CEO_CHAT).map((m) => m.text).join('\n');
    expect(digest).toContain('accepted without review');
    store.close();
  });

  it('never auto-accepts a claim whose contract names a roster member as verifier', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, memory, handler } = buildHandler({ sent });
    store.updateSettings({ claimAutoAcceptHours: 1, timeZone: 'UTC', quietStartHour: 0, quietEndHour: 0 }, 0);
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT }, 0);
    store.setDelegationContract(thread.id, { ...lowCriticalityContract(), verifier: { rosterMemberId: 'member-1' } }, 0);
    await handler.tryHandle(message({ id: 'emp1', text: 'Done', timestamp: 1_000_000 }));
    const ref = store.getFollowUpThread(thread.id)?.completionClaimRef;
    expect(ref).toBeDefined();
    const later = (store.getCompletionClaim(ref ?? '')?.claimedAt ?? 0) + 72 * HOUR;

    const autopilot = new FollowUpAutopilot({
      store, memoryStore: memory,
      sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now: () => later,
    });
    const result = await autopilot.tick(later);

    expect(result.claimsAutoAccepted).toBe(0);
    expect(store.getCompletionClaim(ref ?? '')?.decision).not.toBe('auto_accepted');
    store.close();
  });

  it('never auto-accepts a task without a low-criticality contract', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, memory, handler } = buildHandler({ sent });
    store.updateSettings({ claimAutoAcceptHours: 1, timeZone: 'UTC', quietStartHour: 0, quietEndHour: 0 }, 0);
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT }, 0);
    await handler.tryHandle(message({ id: 'emp1', text: 'Done', timestamp: 1_000_000 }));

    const autopilot = new FollowUpAutopilot({
      store, memoryStore: memory,
      sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now: () => 1_000_000 + 72 * HOUR,
    });
    const result = await autopilot.tick(1_000_000 + 72 * HOUR);

    expect(result.claimsAutoAccepted).toBe(0);
    expect(store.getFollowUpThread(thread.id)?.status).toBe('active');
    store.close();
  });
});

describe('#305 remainder 3: stale-claim escalation ladder', () => {
  it('stages by age: reminder, then escalation, then parked', () => {
    const thresholds = { remindHours: 24, escalateHours: 72, parkHours: 168 };
    expect(claimStaleStageFor(23 * HOUR, thresholds)).toBe('none');
    expect(claimStaleStageFor(24 * HOUR, thresholds)).toBe('reminded');
    expect(claimStaleStageFor(72 * HOUR, thresholds)).toBe('escalated');
    expect(claimStaleStageFor(168 * HOUR, thresholds)).toBe('parked');
  });

  it('reminds once, escalates, then parks the claim back into follow-up — never silent', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const { store, memory, handler } = buildHandler({ sent });
    store.updateSettings({ timeZone: 'UTC', quietStartHour: 0, quietEndHour: 0 }, 0);
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, employeeName: 'Qaswara', taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT }, 0);
    await handler.tryHandle(message({ id: 'emp1', text: 'Done', timestamp: 1_000_000 }));
    const ref = store.getFollowUpThread(thread.id)?.completionClaimRef ?? '';
    const claimedAt = store.getCompletionClaim(ref)?.claimedAt ?? 0;

    const tickAt = async (now: number) => {
      const autopilot = new FollowUpAutopilot({
        store, memoryStore: memory,
        sendDirectMessage: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
        publishSse: () => {},
        now: () => now,
      });
      return autopilot.tick(now);
    };

    await tickAt(claimedAt + 25 * HOUR);
    expect(store.getCompletionClaim(ref)?.staleStage).toBe('reminded');
    const reminders = sent.filter((m) => m.chatId === CEO_CHAT && m.text.includes('still waiting'));
    expect(reminders).toHaveLength(1);

    await tickAt(claimedAt + 26 * HOUR);
    expect(sent.filter((m) => m.chatId === CEO_CHAT && m.text.includes('still waiting'))).toHaveLength(1);

    await tickAt(claimedAt + 73 * HOUR);
    expect(store.getCompletionClaim(ref)?.staleStage).toBe('escalated');

    const parked = await tickAt(claimedAt + 169 * HOUR);
    expect(parked.claimsParked).toBe(1);
    const claim = store.getCompletionClaim(ref);
    expect(claim?.decision).toBe('expired_parked');
    expect(claim?.staleStage).toBe('parked');
    const after = store.getFollowUpThread(thread.id);
    expect(after?.status).toBe('active');
    expect(after?.state).toBe('replied');
    expect(after?.completionClaimRef).toBeNull();
    expect(after?.nextNudgeAt).not.toBeNull();
    expect(sent.some((m) => m.chatId === EMPLOYEE_CHAT)).toBe(true);
    store.close();
  });

  it('rejects stale thresholds that do not ascend', () => {
    const { store } = buildHandler();
    expect(() => store.updateSettings({ claimStaleRemindHours: 72, claimStaleEscalateHours: 24 })).toThrow();
    expect(() => store.updateSettings({ claimStaleParkHours: 0 })).toThrow();
    store.close();
  });
});

describe('#305 remainder: migration and API surfaces', () => {
  it('upgrading a pre-audit database backfills the claim already waiting', async () => {
    const { Database } = await import('bun:sqlite');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { DATA_FILES } = await import('../../src/persistence/sqlite/data-files');
    const dir = mkdtempSync(join(tmpdir(), 'wa305-'));
    try {
      const first = new CeoExecutiveSettingsStore(dir);
      const thread = first.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
      first.updateFollowUpThreadState(thread.id, { state: 'awaiting_verification', completionClaimRef: CLAIM }, 900_000);
      first.close();
      // Roll the database back to its pre-v17 shape: no audit table, no v17+ records.
      const db = new Database(join(dir, DATA_FILES.executive.file));
      db.exec('DROP TABLE ceo_completion_claims');
      db.prepare(`DELETE FROM schema_migrations WHERE version >= 17`).run();
      db.close();

      const upgraded = new CeoExecutiveSettingsStore(dir);
      const claim = upgraded.getCompletionClaim(CLAIM);
      expect(claim?.decision).toBe('pending');
      expect(claim?.threadId).toBe(thread.id);
      expect(upgraded.getSettings().claimAutoAcceptHours).toBeNull();
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the settings API validates claim fields and the claims API exposes the audit', async () => {
    const { Hono } = await import('hono');
    const { registerCeoExecutiveSettingsRoutes } = await import('../../src/server/team-coordinator-executive-routes');
    const store = new CeoExecutiveSettingsStore(':memory:');
    const app = new Hono();
    registerCeoExecutiveSettingsRoutes(app, (c) => c.req.header('x-test-owner') === 'yes', store);
    const prefix = '/api/team-coordinator/v1/executive';
    const req = (path: string, method = 'GET', body?: unknown) => app.request(prefix + path, {
      method, headers: { 'x-test-owner': 'yes', 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    try {
      expect((await req('/ceo-settings', 'PUT', { claimAutoAcceptHours: 0 })).status).toBe(400);
      expect((await req('/ceo-settings', 'PUT', { claimStaleRemindHours: 72, claimStaleEscalateHours: 24 })).status).toBe(400);
      expect((await req('/ceo-settings', 'PUT', { claimAutoAcceptHours: 48 })).status).toBe(200);
      expect(store.getSettings().claimAutoAcceptHours).toBe(48);
      expect((await req('/ceo-settings', 'PUT', { claimAutoAcceptHours: null })).status).toBe(200);
      expect(store.getSettings().claimAutoAcceptHours).toBeNull();

      const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE_CHAT, taskSummary: 'Quarterly report', ceoChatId: CEO_CHAT });
      store.recordCompletionClaim({
        ref: CLAIM, threadId: thread.id, chatId: EMPLOYEE_CHAT, taskKey: thread.taskKey, messageId: 'emp1',
        evidence: { files: [], links: [], messagesSinceStart: 1 }, contractRevision: null, criticality: 'normal',
      }, 900_000);
      const res = await req(`/followups/${encodeURIComponent(EMPLOYEE_CHAT)}/completion-claims`);
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      const claims = typeof body === 'object' && body !== null && 'claims' in body && Array.isArray(body.claims) ? body.claims : [];
      const first = claims[0];
      expect(typeof first === 'object' && first !== null && 'ref' in first ? first.ref : null).toBe(CLAIM);
      expect((await req(`/followups/${encodeURIComponent('missing@s.whatsapp.net')}/completion-claims`)).status).toBe(404);
    } finally {
      store.close();
    }
  });
});
