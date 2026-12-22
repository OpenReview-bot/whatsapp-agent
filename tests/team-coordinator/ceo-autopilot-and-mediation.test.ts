import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { ConflictMediator } from '../../src/agent/team-coordinator/executive/conflict-mediator';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import type { AgentDraft, ChatMessage, ChatSummary, ContactDossier } from '../../src/domain/types';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

function makeMemoryDouble() {
  const chats = new Map<string, ChatSummary>();
  const drafts: AgentDraft[] = [];
  const dossiers = new Map<string, ContactDossier>();
  const messagesByChat = new Map<string, ChatMessage[]>();
  return {
    chats,
    drafts,
    dossiers,
    messagesByChat,
    getMessages: (chatId?: string) => (chatId ? messagesByChat.get(chatId) ?? [] : []),
    saveDraft: (d: AgentDraft) => { drafts.push(d); },
    getDraftOutcome: () => 'waiting' as const,
    getDraft: (id: string) => drafts.find((d) => d.id === id),
    getDossier: (chatId: string) => dossiers.get(chatId),
    saveDossier: (d: ContactDossier) => { dossiers.set(d.chatId, d); },
    getChat: (chatId: string) => chats.get(chatId),
    saveChat: (c: ChatSummary) => { chats.set(c.id, c); },
  };
}

describe('CEO Agency Autopilot, Roster & Conflict Mediation', () => {
  it('resolves team members from roster by name/role without phone number', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    store.upsertRosterMember({ name: 'قسورة', role: 'Backend', phone: '+201111104875', aliases: ['qaswara'] });

    const memory = makeMemoryDouble();
    const sent: Array<{ chatId: string; text: string }> = [];
    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            isExecutiveCommand: true,
            employeeName: 'قسورة',
            messageToSend: 'أهلاً قسورة، إيه أخبار التاسك؟',
            taskSummary: 'متابعة الباك إند',
          }),
        }),
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });

    const ceoMsg: ChatMessage = {
      id: 'c1',
      chatId: '201092677269@s.whatsapp.net',
      sender: '201092677269@s.whatsapp.net',
      text: 'اسأل قسورة عن التاسك',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    };

    const res = await handler.tryHandle(ceoMsg);
    expect(res?.decision.action).toBe('reply');
    expect(sent.length).toBe(1);
    expect(sent[0]?.chatId).toBe('201111104875@s.whatsapp.net');
    store.close();
  });

  it('auto-snoozes sick_leave replies and respects customizable cadence, quiet hours, and daily digest', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({
      ceoPhone: '+201092677269',
      executionMode: 'direct',
      autoFollowUpEnabled: true,
      quietStartHour: 22,
      quietEndHour: 8,
      nudgeIntervalsMinutes: [60, 120],
      digestTimes: ['10:00'],
    });

    let nowMs = new Date(2026, 11, 6, 10, 5, 0).getTime();
    store.upsertFollowUpThread({
      chatId: '201111104875@s.whatsapp.net',
      employeeName: 'قسورة',
      taskSummary: 'تسليم API',
      ceoChatId: '201092677269@s.whatsapp.net',
      nextNudgeAt: nowMs - 1000,
    }, nowMs - 60_000);

    const memory = makeMemoryDouble();
    const sent: Array<{ chatId: string; text: string }> = [];
    const autopilot = new FollowUpAutopilot({
      store,
      memoryStore: memory,
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
      now: () => nowMs,
    });

    // Tick at 10:05 -> sends Nudge #1 + Daily Digest (10:00 slot)
    const first = await autopilot.tick();
    expect(first.nudged).toBe(1);
    expect(first.digestSent).toBe(true);
    expect(sent.some((s) => s.chatId === '201111104875@s.whatsapp.net')).toBe(true);
    expect(sent.some((s) => s.chatId === '201092677269@s.whatsapp.net' && s.text.includes('ملخص المتابعة اليومي'))).toBe(true);

    // Same 10:00 slot -> digest is idempotent
    const second = await autopilot.tick();
    expect(second.digestSent).toBe(false);

    // Employee replies sick_leave -> auto-snoozed for 24h
    store.updateFollowUpThreadState('201111104875@s.whatsapp.net', {
      state: 'sick_snoozed',
      snoozedUntil: nowMs + 24 * 60 * 60_000,
    }, nowMs);
    nowMs += 3 * 60 * 60_000;
    const whileSick = await autopilot.tick();
    expect(whileSick.nudged).toBe(0);
    store.close();
  });

  for (const notifyPolicy of ['important', 'all'] as const) {
    it(`keeps mediation suggestions advisory with notify policy ${notifyPolicy}`, async () => {
      const store = new CeoExecutiveSettingsStore(':memory:');
      const ceo = '201092677269@s.whatsapp.net';
      const now = Date.UTC(2026, 11, 12, 10);
      try {
        store.updateSettings({ ceoPhone: '+201092677269', notifyPolicy, timeZone: 'UTC', mediationMinWaitMinutes: 0 });
        const peer = store.upsertRosterMember({ name: 'Sarah', role: 'Design', phone: '+201222222222' });
        const thread = store.createFollowUpTask({ chatId: '201111104875@s.whatsapp.net', taskSummary: 'Launch assets', ceoChatId: ceo }, now);
        const sent: Array<{ chatId: string; text: string }> = [];
        const mediator = new ConflictMediator({
          store, memoryStore: makeMemoryDouble(), now: () => now,
          provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({
            outcome: 'escalate_to_ceo', summary: 'Waiting for assets', optionA: 'Ask for an update', optionB: 'Review later',
            brief: {
              coreDisagreement: 'Unclear dependency', sideA: { needs: 'Asset handover', constraint: 'Launch deadline' },
              sideB: { needs: 'Invented second position', constraint: 'Unverified constraint' }, agreements: ['Not confirmed'],
              middleOption: { action: 'Provisional revision', owner: 'Sarah', by: 'Thursday' }, confidence: 'high'
            }
          }) }) }),
          sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
          publishSse: () => {},
        });
        const conflict = await mediator.mediate({
          thread, employeeMessageText: 'Waiting on design', peerNameOrRole: peer.name, sourceMessageId: 'report-x',
        });
        if (!conflict) throw new Error('Expected a conflict');
        expect(conflict.options.map((option) => option.label)).toEqual(['Ask for an update', 'Review later']);
        expect(conflict.status).toBe('escalated_to_ceo');
        expect(sent).toHaveLength(1);
        expect(sent[0]?.chatId).toBe(ceo);
        expect(sent[0]?.text).not.toContain('Invented second position');
        if (notifyPolicy === 'all') {
          expect(sent[0]?.text).toContain('Provisional revision');
          expect(store.getConflictBrief(conflict.id)?.sideB).toBeNull();
          expect(store.getConflictBrief(conflict.id)?.confidence).toBe('low');
        } else {
          expect(sent[0]?.text).not.toContain('Provisional revision');
          expect(store.getConflictBrief(conflict.id)).toBeNull();
        }
      } finally {
        store.close();
      }
    });
  }

  it('auto-resolves peer conflicts when deliverable exists and executes CEO A/B decision when escalated', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222' });
    // Dated before the mediator's clock, so the wait recorded below belongs to this task.
    const thread = store.upsertFollowUpThread({
      chatId: '201111104875@s.whatsapp.net',
      employeeName: 'قسورة',
      taskSummary: 'تنفيذ اللاندينج',
      ceoChatId: '201092677269@s.whatsapp.net',
    }, Date.UTC(2026, 11, 12, 9));

    const memory = makeMemoryDouble();
    memory.messagesByChat.set('201222222222@s.whatsapp.net', [
      {
        id: 's1',
        chatId: '201222222222@s.whatsapp.net',
        sender: '201222222222@s.whatsapp.net',
        text: 'بعت لينك فيجما النهائي: https://figma.com/file/123',
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      },
    ]);

    const sent: Array<{ chatId: string; text: string }> = [];
    // #295: a fixed clock inside the colleague's working hours, so the timing rules let mediation run.
    store.updateSettings({ timeZone: 'UTC' });
    const mediatorAuto = new ConflictMediator({
      now: () => Date.UTC(2026, 11, 12, 10),
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            outcome: 'auto_resolved',
            summary: 'سارة بعتت لينك فيجما بالفعل',
            messageToEmployee: 'يا قسورة، سارة بتقول إن التصميم اتسلم: https://figma.com/file/123',
          }),
        }),
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });

    const resolvedConflict = await mediatorAuto.mediate({
      thread,
      employeeMessageText: 'مستني التصميم من سارة',
      peerNameOrRole: 'سارة',
      sourceMessageId: 'msg-auto',
    });
    expect(resolvedConflict?.status).toBe('auto_resolved');
    expect(
      sent.some(
        (s) =>
          s.chatId === '201111104875@s.whatsapp.net' &&
          s.text === 'يا قسورة، سارة بتقول إن التصميم اتسلم: https://figma.com/file/123',
      ),
    ).toBe(true);

    // Now test escalation + CEO "A" shortcut. #295: the mediator asks the colleague first, so the
    // escalation arrives after the window closes rather than on the first pass.
    let clock = Date.UTC(2026, 11, 12, 10);
    const mediatorEscalate = new ConflictMediator({
      now: () => clock,
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({
        generateContent: async () => ({
          text: JSON.stringify({
            outcome: 'escalate_to_ceo',
            summary: 'خلاف على أولوية تسليم عميل A قبل عميل B',
            optionA: 'تسليم عميل A أولاً',
            optionB: 'تأجيل عميل A ليوم غد',
          }),
        }),
      }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });
    store.updateFollowUpThreadState(thread.id, { state: 'blocked' }, Date.UTC(2026, 11, 12, 10));
    expect(await mediatorEscalate.mediate({
      thread,
      employeeMessageText: 'سارة مش فاضية عشان عميل تاني',
      peerNameOrRole: 'سارة',
      sourceMessageId: 'msg-escalate',
    })).toBeNull();
    // The colleague was asked, the CEO was told it is checking with them, and the conflict is still open.
    expect(sent.some((s) => s.chatId === '201222222222@s.whatsapp.net')).toBe(true);
    expect(store.listConflicts().some((c) => c.status === 'escalated_to_ceo')).toBe(false);
    clock += 46 * 60_000;
    expect(await mediatorEscalate.resumeDueWaits()).toBe(1);
    const escalated = store.listConflicts().find((c) => c.status === 'escalated_to_ceo');
    expect(escalated?.status).toBe('escalated_to_ceo');

    const handler = new CeoCommandHandler({
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}' }) }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: () => {},
    });
    const ceoChoice = await handler.tryHandle({
      id: 'ceo-choice',
      chatId: '201092677269@s.whatsapp.net',
      sender: '201092677269@s.whatsapp.net',
      text: 'A',
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text',
    });
    expect(ceoChoice?.decision.intent).toBe('executive_conflict_resolution');
    expect(escalated ? store.getConflict(escalated.id)?.status : undefined).toBe('resolved');
    store.close();
  });
});

describe('ConflictMediator owner control and privacy (#288)', () => {
  const EMPLOYEE = '201111104875@s.whatsapp.net';
  const PEER = '201222222222@s.whatsapp.net';
  const CEO = '201092677269@s.whatsapp.net';

  function mediation(executionMode: 'direct' | 'approval', analysis: Record<string, string>, peerTexts?: Array<{ text: string }>) {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode, timeZone: 'UTC' });
    store.upsertRosterMember({ name: 'سارة', role: 'Design', phone: '+201222222222' });
    const thread = store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'قسورة', taskSummary: 'تنفيذ اللاندينج', ceoChatId: CEO });
    const memory = makeMemoryDouble();
    const texts = peerTexts ?? [{ text: 'خلصت التصميم وبعته للعميل وقال إن الميزانية هتتقلص الشهر الجاي: https://figma.com/file/123' }];
    memory.messagesByChat.set(PEER, texts.map(({ text }, index) => ({
      id: `s${index}`, chatId: PEER, sender: PEER, timestamp: Date.now() + index, isFromMe: false, type: 'text' as const, text,
    })));
    const sent: Array<{ chatId: string; text: string }> = [];
    const events: string[] = [];
    const mediator = new ConflictMediator({
      now: () => Date.UTC(2026, 11, 12, 10),
      store,
      memoryStore: memory,
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify(analysis) }) }),
      sendDirectMessage: async (chatId, text) => { sent.push({ chatId, text }); },
      publishSse: (event) => { events.push(event); },
    });
    const run = () => mediator.mediate({ thread, employeeMessageText: 'مستني التصميم من سارة', peerNameOrRole: 'سارة', sourceMessageId: 'msg-1' });
    return { store, memory, sent, events, run };
  }

  const resolved = {
    outcome: 'auto_resolved',
    summary: 'سارة سلمت التصميم',
    messageToEmployee: 'يا قسورة، سارة بتقول إن التصميم اتسلم، اللينك: https://figma.com/file/123',
  };

  it('turns the message to the employee into a draft in approval mode', async () => {
    const f = mediation('approval', resolved);
    try {
      const conflict = await f.run();
      expect(f.sent).toEqual([]);
      expect(f.memory.drafts).toEqual([expect.objectContaining({ chatId: EMPLOYEE, proposedReply: resolved.messageToEmployee, status: 'pending' })]);
      expect(f.events).toContain('new_draft');
      expect(conflict).toMatchObject({ status: 'auto_resolved', resolution: expect.stringContaining('draft') });
    } finally {
      f.store.close();
    }
  });

  it('holds a message that repeats the peer\'s private words as a draft, even in direct mode', async () => {
    const f = mediation('direct', {
      ...resolved,
      messageToEmployee: 'سارة قالت: خلصت التصميم وبعته للعميل وقال إن الميزانية هتتقلص الشهر الجاي',
    });
    try {
      await f.run();
      expect(f.sent).toEqual([]);
      expect(f.memory.drafts).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it.each([
    ['a short quote', 'سارة قالت الميزانية هتتقلص الشهر'],
    ['a quote without the diacritics the peer typed', 'سارة بتقول خلصت التصميم وبعته'],
    ['a link the peer shared before the deliverable', 'سارة بعتت ده: https://drive.google.com/personal-cv'],
  ])('holds %s as a draft in direct mode', async (_case, messageToEmployee) => {
    const f = mediation('direct', { ...resolved, messageToEmployee }, [
      { text: 'ده الـ CV بتاعي: https://drive.google.com/personal-cv' },
      { text: 'خلصتُ التصميمَ وبعتُّه للعميل، والعميل قال الميزانية هتتقلص الشهر الجاي' },
      { text: 'اللينك النهائي: https://figma.com/file/123' },
    ]);
    try {
      await f.run();
      expect(f.sent).toEqual([]);
      expect(f.memory.drafts).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('keeps one draft per employee message when the mediation runs again', async () => {
    const f = mediation('approval', resolved);
    try {
      await f.run();
      const [first] = f.memory.drafts;
      if (!first) throw new Error('Expected a draft');
      f.memory.drafts[0] = { ...first, status: 'rejected' };
      await f.run();
      expect(f.memory.drafts).toEqual([expect.objectContaining({ status: 'rejected' })]);
    } finally {
      f.store.close();
    }
  });

  it('sends a paraphrase with the peer\'s link directly in direct mode', async () => {
    const f = mediation('direct', resolved);
    try {
      const conflict = await f.run();
      expect(f.sent).toEqual([{ chatId: EMPLOYEE, text: resolved.messageToEmployee }]);
      expect(f.memory.drafts).toEqual([]);
      expect(conflict?.status).toBe('auto_resolved');
    } finally {
      f.store.close();
    }
  });

  it('still tells the CEO directly about an escalation in approval mode, with the peer question turned off', async () => {
    const f = mediation('approval', { outcome: 'escalate_to_ceo', summary: 'تعارض أولويات', optionA: 'أ', optionB: 'ب' });
    // #295: the owner turned the private question off, so this is the immediate-escalation path.
    f.store.updateSettings({ mediationAskPeer: false });
    try {
      await f.run();
      expect(f.sent).toEqual([expect.objectContaining({ chatId: CEO })]);
      expect(f.memory.drafts).toEqual([]);
    } finally {
      f.store.close();
    }
  });
});
