import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSchemaVersions } from '../../src/persistence/sqlite/migrations';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { isAcknowledgementOnly } from '../../src/agent/team-coordinator/executive/reply-triage';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { zonedSlot } from '../../src/domain/zoned-time';
import type { ChatMessage, ChatSummary } from '../../src/domain/types';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #306: an employee reply reaches the CEO only when it matters, and never as the employee's own words
// under the default policy. Every reply keeps a routing outcome and its reason.
const CEO = '201092677269@s.whatsapp.net';
const EMPLOYEE = '201111104875@s.whatsapp.net';

function message(text: string): ChatMessage {
  return { id: `m-${crypto.randomUUID()}`, chatId: EMPLOYEE, sender: EMPLOYEE, text, timestamp: Date.now(), isFromMe: false, type: 'text' };
}

function fixture(classification: unknown = { intent: 'general_update' }, options: { failModel?: boolean } = {}) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
  store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
  const chats = new Map<string, ChatSummary>();
  const sent: Array<{ chatId: string; text: string }> = [];
  const prompts: string[] = [];
  let sendsFail = false;
  const handler = new CeoCommandHandler({
    store,
    memoryStore: {
      getMessages: () => [],
      saveDraft: () => {},
      getDraftOutcome: () => 'waiting' as const,
      getChat: (chatId: string) => chats.get(chatId),
      saveChat: (chat: ChatSummary) => { chats.set(chat.id, chat); },
    },
    provider: llmProviderFromGeminiStub({
      generateContent: async (contents) => {
        const part = contents[0]?.parts?.[0];
        prompts.push(part && 'text' in part && typeof part.text === 'string' ? part.text : '');
        if (options.failModel) throw new Error('model unavailable');
        return { text: JSON.stringify(classification) };
      },
    }),
    sendDirectMessage: async (chatId, text) => {
      if (sendsFail) throw new Error('socket closed');
      sent.push({ chatId, text });
    },
    publishSse: () => {},
  });
  const handleRaw = (m: ChatMessage) => handler.tryHandle(m);
  const failSends = () => { sendsFail = true; };
  const reply = async (text: string) => {
    const result = await handler.tryHandle(message(text));
    expect(result?.decision).toMatchObject({ action: 'ignore', intent: 'executive_employee_reply' });
  };
  return { store, sent, prompts, reply, handleRaw, failSends };
}

describe('employee reply triage (#306)', () => {
  it('defaults to messaging the CEO only for what matters', () => {
    const f = fixture();
    try {
      expect(f.store.getSettings().notifyPolicy).toBe('important');
      expect(f.store.updateSettings({ notifyPolicy: 'digest_only' }).notifyPolicy).toBe('digest_only');
    } finally {
      f.store.close();
    }
  });

  it.each(['ok', 'تمام', '👍', 'ماشي يا فندم 🙏', 'حاضر', 'Thanks!', 'on it', 'أبشر'])('logs "%s" without a model call or a CEO message', async (text) => {
    const f = fixture();
    try {
      await f.reply(text);
      expect(f.prompts).toEqual([]);
      expect(f.sent).toEqual([]);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason])).toEqual([['ignore', 'acknowledgement']]);
    } finally {
      f.store.close();
    }
  });

  it('tells acknowledgements apart from short replies that carry news', () => {
    for (const text of ['ok', 'تمام 👍', '👌👌', 'تسلم', '🙏🏽', 'اوكاي']) expect(isAcknowledgementOnly(text)).toBe(true);
    // A yes or no answers the last reminder's question, and a status emoji is news.
    for (const text of ['تم', 'خلصت', 'ok but the printer is broken', 'بكرة الصبح', 'مش هقدر النهاردة', '', 'أيوه', 'آه', 'اكيد', 'sure', 'ان شاء الله', '✅', '❌', '🤒', '?', 'تمام ✅', 'ok 🤒', 'okay но не успею', 'تمام؟', 'ok?']) {
      expect(isAcknowledgementOnly(text)).toBe(false);
    }
  });

  it('leaves the task as it stands when the reply only acknowledges', async () => {
    const f = fixture();
    try {
      const eta = Date.now() + 2 * 60 * 60_000;
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000 });
      await f.reply('تمام');
      const thread = f.store.getFollowUpThread(EMPLOYEE);
      expect(thread).toMatchObject({ state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000 });
      expect(thread?.lastEmployeeReplyAt).not.toBeNull();
    } finally {
      f.store.close();
    }
  });

  it('counts an acknowledgement as the answer to an open check-in and to a plain reminder', async () => {
    const f = fixture();
    try {
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: Date.now() - 60_000, checkInSentAt: Date.now() - 30_000, nextNudgeAt: null });
      await f.reply('تمام');
      const answered = f.store.getFollowUpThread(EMPLOYEE);
      expect(answered).toMatchObject({ state: 'replied', etaAt: null, checkInSentAt: null });
      expect(answered?.nextNudgeAt).toBeGreaterThan(Date.now());

      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'pending', etaAt: null, checkInSentAt: null, nextNudgeAt: Date.now() + 60_000 });
      await f.reply('ok');
      const replied = f.store.getFollowUpThread(EMPLOYEE);
      expect(replied).toMatchObject({ state: 'replied' });
      expect(replied?.nextNudgeAt).toBeGreaterThan(Date.now() + 60_000);
    } finally {
      f.store.close();
    }
  });

  it('sends a file with a short caption to the classifier', async () => {
    const f = fixture({ intent: 'done', ceoSummary: 'Sara sent the deck.' });
    try {
      const file: ChatMessage = { ...message('تمام 👍'), type: 'document' };
      await f.handleRaw(file);
      expect(f.prompts.filter((p) => !p.includes('Write your next WhatsApp message'))).toHaveLength(1);
      // #305: the file is the evidence, and the claim waits for the CEO's check.
      expect(f.store.getFollowUpThread(EMPLOYEE)?.state).toBe('awaiting_verification');
    } finally {
      f.store.close();
    }
  });

  it('keeps following up after a reply kept for the digest', async () => {
    const f = fixture({ intent: 'general_update', ceoSummary: 'Sara is working on it.' });
    try {
      await f.reply('شغالة عليها');
      expect(f.store.getFollowUpThread(EMPLOYEE)?.nextNudgeAt).toBeGreaterThan(Date.now());
    } finally {
      f.store.close();
    }
  });

  it('leaves the task as it stands when the classifier cannot read the reply', async () => {
    const f = fixture(undefined, { failModel: true });
    try {
      const eta = Date.now() + 60 * 60_000;
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000, blockerReason: 'waiting on print shop' });
      await f.reply('...');
      expect(f.store.getFollowUpThread(EMPLOYEE)).toMatchObject({ state: 'eta_committed', etaAt: eta, blockerReason: 'waiting on print shop' });
    } finally {
      f.store.close();
    }
  });

  it('keeps a later progress update for the digest', async () => {
    const f = fixture({ intent: 'general_update', ceoSummary: 'Sara is halfway through the deck.' });
    try {
      f.store.updateFollowUpThreadState(EMPLOYEE, { lastEmployeeReplyAt: Date.now() - 60_000 });
      await f.reply('شغالة فيه ووصلت للنص');
      expect(f.sent).toEqual([]);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => r.routing)).toEqual(['digest']);
    } finally {
      f.store.close();
    }
  });

  it('sends a neutral availability line for sick leave, without the employee\'s words or the reason', async () => {
    const f = fixture({ intent: 'sick_leave', blockerReason: 'عندها سخونية', ceoSummary: 'سارة عندها سخونية وهتروح للدكتور' });
    try {
      await f.reply('والله عندي سخونية ورايحة للدكتور');
      expect(f.sent).toHaveLength(1);
      const text = f.sent[0]?.text ?? '';
      expect(text).toContain('Sara');
      expect(text).toContain('Q1 deck');
      for (const word of ['سخونية', 'الدكتور', 'والله']) expect(text).not.toContain(word);
      expect(f.store.getFollowUpThread(EMPLOYEE)?.blockerReason).toBeNull();
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason])).toEqual([['notify', 'absence']]);
    } finally {
      f.store.close();
    }
  });

  it('brings a blocker to the CEO at once with the decision it needs, in summary form', async () => {
    const f = fixture({ intent: 'blocked', blockerReason: 'no access to the brand files', ceoSummary: 'Sara cannot open the brand files.' });
    try {
      await f.reply('يا جماعة مش قادرة أفتح ملفات البراند خالص من امبارح');
      expect(f.sent).toHaveLength(1);
      const text = f.sent[0]?.text ?? '';
      expect(f.sent[0]?.chatId).toBe(CEO);
      expect(text).toContain('Sara cannot open the brand files.');
      expect(text).toContain('محتاج قرارك');
      expect(text).not.toContain('امبارح');
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason])).toEqual([['decide', 'blocker']]);
    } finally {
      f.store.close();
    }
  });

  it('reports a completion claim as a short summary', async () => {
    const f = fixture({ intent: 'done', ceoSummary: 'Sara says the deck is finished.' });
    try {
      await f.reply('خلصت الديك وبعتهولك على الميل');
      expect(f.sent.map((s) => s.text)).toEqual([expect.stringContaining('Sara says the deck is finished.')]);
      expect(f.sent[0]?.text).not.toContain('الميل');
    } finally {
      f.store.close();
    }
  });

  it('tells the CEO a reply needs a look when the classifier fails, without quoting it', async () => {
    const f = fixture(undefined, { failModel: true });
    try {
      await f.reply('العميل رافض، محتاج قرارك');
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]?.text).toContain('Sara');
      expect(f.sent[0]?.text).not.toContain('العميل رافض');
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason])).toEqual([['notify', 'unreadable']]);
    } finally {
      f.store.close();
    }
  });

  it('treats an intent outside the list as a reply it could not read', async () => {
    const f = fixture({ intent: 'question', ceoSummary: 'Sara needs Drive access.' });
    try {
      await f.reply('محتاج صلاحية على الدرايف');
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason])).toEqual([['notify', 'unreadable']]);
      expect(f.sent).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });

  it('asks the classifier for a summary in the CEO\'s language without personal details', async () => {
    const f = fixture();
    try {
      f.store.updateSettings({ messageLocale: 'en' });
      await f.reply('شغالة فيه');
      expect(f.prompts[0]).toContain('ceoSummary');
      expect(f.prompts[0]).toContain('English');
      expect(f.prompts[0]).toMatch(/never quote/i);
      expect(f.prompts[0]).toMatch(/blockerReason[^\n]*personal reason/);
    } finally {
      f.store.close();
    }
  });

  it('forwards every reply word for word when the owner picks "all"', async () => {
    const f = fixture({ intent: 'sick_leave' });
    try {
      f.store.updateSettings({ notifyPolicy: 'all' });
      await f.reply('ok');
      await f.reply('والله تعبانة');
      expect(f.sent.map((s) => s.text)).toEqual([expect.stringContaining('"ok"'), expect.stringContaining('والله تعبانة')]);
    } finally {
      f.store.close();
    }
  });

  it('messages the CEO about nothing right away when the owner picks "digest_only"', async () => {
    const f = fixture({ intent: 'blocked', blockerReason: 'no access' });
    try {
      f.store.updateSettings({ notifyPolicy: 'digest_only' });
      await f.reply('مش قادرة أفتح الملفات');
      expect(f.sent).toEqual([]);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => r.routing)).toEqual(['decide']);
    } finally {
      f.store.close();
    }
  });
});

describe('reply routing log (#306)', () => {
  it('records whether the CEO was really told, once per message', async () => {
    const f = fixture({ intent: 'done', ceoSummary: 'Sara says the deck is finished.' });
    try {
      const done = message('خلصت');
      f.failSends();
      await f.handleRaw(done);
      await f.handleRaw(done);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.messagedCeo])).toEqual([['notify', false]]);
    } finally {
      f.store.close();
    }
  });

  it('puts the latest digest summary and the agreed time in the digest', async () => {
    const f = fixture({ intent: 'eta_committed', etaMinutesFromNow: 120, ceoSummary: 'Sara will send the deck in two hours.' });
    try {
      f.store.updateFollowUpThreadState(EMPLOYEE, { lastEmployeeReplyAt: Date.now() - 60_000 });
      await f.reply('هبعته كمان ساعتين');
      expect(f.sent).toEqual([]);
      const now = Date.now();
      f.store.updateSettings({ timeZone: 'UTC', digestTimes: [zonedSlot(now, 'UTC').hhmm] });
      const digests: string[] = [];
      const autopilot = new FollowUpAutopilot({
        store: f.store, memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const }, publishSse: () => {}, now: () => now,
        sendDirectMessage: async (_chatId, text) => { digests.push(text); },
      });
      expect((await autopilot.tick()).digestSent).toBe(true);
      const eta = f.store.getFollowUpThread(EMPLOYEE)?.etaAt ?? 0;
      expect(digests[0]).toContain('Sara will send the deck in two hours.');
      expect(digests[0]).toContain(zonedSlot(eta, 'UTC').hhmm);
    } finally {
      f.store.close();
    }
  });
});

describe('digest summary freshness (#306)', () => {
  it('drops an older summary once a newer reply carries none, but not for an acknowledgement', () => {
    const f = fixture();
    try {
      const taskKey = f.store.getFollowUpThread(EMPLOYEE)?.taskKey ?? '';
      const base = { chatId: EMPLOYEE, taskKey, messagedCeo: false } as const;
      f.store.recordReplyRouting({ ...base, messageId: 'a', routing: 'digest', reason: 'new_time', summary: 'Will deliver by 3 PM' }, 1);
      f.store.recordReplyRouting({ ...base, messageId: 'b', routing: 'ignore', reason: 'acknowledgement', summary: null }, 2);
      expect(f.store.latestReplySummaries().get(EMPLOYEE)).toBe('Will deliver by 3 PM');
      f.store.recordReplyRouting({ ...base, messageId: 'c', routing: 'notify', reason: 'absence', summary: null }, 3);
      expect(f.store.latestReplySummaries().has(EMPLOYEE)).toBe(false);
    } finally {
      f.store.close();
    }
  });
});

describe('reply routing retention (#306)', () => {
  it('prunes old rows but keeps the newest summary of each task', () => {
    const f = fixture();
    try {
      const taskKey = f.store.getFollowUpThread(EMPLOYEE)?.taskKey ?? '';
      const day = 24 * 60 * 60_000;
      const base = { chatId: EMPLOYEE, taskKey, messagedCeo: false } as const;
      f.store.recordReplyRouting({ ...base, messageId: 'a', routing: 'digest', reason: 'progress_update', summary: 'Old' }, 1);
      f.store.recordReplyRouting({ ...base, messageId: 'b', routing: 'digest', reason: 'waiting_on_peer', summary: 'Waiting on the client' }, 2);
      f.store.recordReplyRouting({ chatId: 'other@s.whatsapp.net', taskKey: 'x', messagedCeo: false, messageId: 'c', routing: 'ignore', reason: 'acknowledgement', summary: null }, 40 * day);
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => r.messageId)).toEqual(['b']);
      expect(f.store.latestReplySummaries().get(EMPLOYEE)).toBe('Waiting on the client');
    } finally {
      f.store.close();
    }
  });
});

describe('notify policy setting (#306)', () => {
  it('saves a valid policy over the API and refuses anything else', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    try {
      const app = new Hono();
      registerCeoExecutiveSettingsRoutes(app, () => true, store);
      const put = (body: unknown) => app.request('/api/team-coordinator/v1/executive/ceo-settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const bad = await put({ notifyPolicy: 'sometimes' });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: 'invalid_notify_policy' });
      expect(store.getSettings().updatedAt).toBe(0);
      const ok = await put({ notifyPolicy: 'all' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ notifyPolicy: 'all' });
    } finally {
      store.close();
    }
  });
});

describe('reply routing schema (#306)', () => {
  it('adds the routing log and the policy as migration 2 on a store already at the baseline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exec-306-'));
    try {
      // Build a store, then take it back to the baseline as a database from before #306 would be.
      new CeoExecutiveSettingsStore(dir).close();
      const db = new Database(join(dir, 'executive-ceo.sqlite'));
      db.run('DROP TABLE ceo_reply_routing');
      db.run('ALTER TABLE ceo_executive_settings DROP COLUMN notify_policy');
      // Undo the later migrations too (#295), since a database from before #306 had none of them.
      db.run('DROP TABLE team_mediation_decisions');
      db.run('ALTER TABLE ceo_executive_settings DROP COLUMN mediation_min_wait_minutes');
      // ...and the owner preferences (#308).
      db.run('DROP TABLE executive_draft_edits');
      db.run('DROP TABLE executive_preferences');
      db.run('DROP TABLE executive_preference_settings');
      db.run(`DELETE FROM schema_migrations WHERE store = 'executive' AND version >= 2`);
      db.close();
      const store = new CeoExecutiveSettingsStore(dir);
      try {
        expect(store.updateSettings({ notifyPolicy: 'all' }).notifyPolicy).toBe('all');
        expect(() => store.recordReplyRouting({ chatId: EMPLOYEE, taskKey: 't', messageId: 'm', routing: 'ignore', reason: 'acknowledgement', messagedCeo: false, summary: null })).not.toThrow();
      } finally {
        store.close();
      }
      const check = new Database(join(dir, 'executive-ceo.sqlite'));
      // 18 since #304's contract audit landed above #305's completion_claims audit (17).
      expect(readSchemaVersions(check)).toEqual([{ store: 'executive', version: 19 }]);
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the first answer to a CEO request and the reply to the team member', () => {
  it('tells the CEO the first answer right away, even when it would wait for the digest', async () => {
    const f = fixture({ intent: 'eta_committed', etaMinutesFromNow: 4 * 24 * 60, ceoSummary: 'Sara needs three to four more days.' });
    try {
      await f.reply('لسه شغالة، محتاجة تلات أربع أيام');
      expect(f.sent.filter((s) => s.chatId === CEO).map((s) => s.text).join('\n')).toContain('Sara needs three to four more days.');
      await f.reply('وصلت للنص');
      expect(f.sent.filter((s) => s.chatId === CEO)).toHaveLength(1);
    } finally {
      f.store.close();
    }
  });
});

const CEO_CHAT: ChatSummary = { id: CEO, name: 'Kaswara', unreadCount: 0, isGroup: false, agentMode: 'autopilot' };

function followUpFixture(executionMode: 'direct' | 'approval', classification: unknown = { intent: 'eta_committed', etaMinutesFromNow: 4 * 24 * 60, ceoSummary: 'Sara needs four days.' }) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201092677269', executionMode });
  store.upsertFollowUpThread({ chatId: EMPLOYEE, employeeName: 'Sara', taskSummary: 'Q1 deck', ceoChatId: CEO });
  const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
  const prompts: string[] = [];
  const handler = new CeoCommandHandler({
    store,
    memoryStore: {
      getMessages: () => [],
      saveDraft: () => {},
      getDraftOutcome: () => 'waiting' as const,
      getChat: (chatId: string) => (chatId === CEO ? CEO_CHAT : undefined),
      saveChat: () => {},
    },
    provider: llmProviderFromGeminiStub({
      generateContent: async (contents) => {
        const part = contents[0]?.parts?.[0];
        const prompt = part && 'text' in part && typeof part.text === 'string' ? part.text : '';
        prompts.push(prompt);
        if (prompt.includes('Write your next WhatsApp message')) {
          return { text: JSON.stringify({ reply: 'أنا يحيى، شغال مع Kaswara. تمام، هتابع معاكي بعد أربع أيام.' }) };
        }
        return { text: JSON.stringify(classification) };
      },
    }),
    sendDirectMessage: async (chatId, text, logicalId) => { sent.push({ chatId, text, logicalId }); },
    publishSse: () => {},
    assistantName: () => 'يحيى',
  });
  return { store, sent, prompts, handler };
}

describe('the assistant answers the team member in direct mode', () => {
  it('acknowledges the agreed time and says who it is', async () => {
    const f = followUpFixture('direct');
    try {
      const m = message('محتاجة أربع أيام، بس إنت مين؟');
      await f.handler.tryHandle(m);
      const toEmployee = f.sent.filter((s) => s.chatId === EMPLOYEE);
      expect(toEmployee).toEqual([{ chatId: EMPLOYEE, text: expect.stringContaining('يحيى'), logicalId: `employee_followup:${EMPLOYEE}:${m.id}` }]);
      const prompt = f.prompts.find((p) => p.includes('Write your next WhatsApp message')) ?? '';
      expect(prompt).toContain('You are يحيى');
      expect(prompt).toContain('on behalf of Kaswara');
      expect(prompt).toContain('agreed time');
    } finally {
      f.store.close();
    }
  });

  it('stays silent toward the team member in approval mode', async () => {
    const f = followUpFixture('approval');
    try {
      await f.handler.tryHandle(message('محتاجة أربع أيام'));
      expect(f.sent.filter((s) => s.chatId === EMPLOYEE)).toEqual([]);
      expect(f.prompts.some((p) => p.includes('Write your next WhatsApp message'))).toBe(false);
    } finally {
      f.store.close();
    }
  });

  it('does not answer a plain acknowledgement', async () => {
    const f = followUpFixture('direct');
    try {
      await f.handler.tryHandle(message('تمام'));
      expect(f.sent.filter((s) => s.chatId === EMPLOYEE)).toEqual([]);
    } finally {
      f.store.close();
    }
  });
});

describe('a reply with no news about the task', () => {
  it('answers the question and keeps the agreed time and the digest summary', async () => {
    const f = followUpFixture('direct', { intent: 'general_update', taskNews: false, ceoSummary: 'unclear reply' });
    try {
      const eta = Date.now() + 3 * 24 * 60 * 60_000;
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000, lastEmployeeReplyAt: Date.now() - 60_000 });
      const taskKey = f.store.getFollowUpThread(EMPLOYEE)?.taskKey ?? '';
      f.store.recordReplyRouting({ chatId: EMPLOYEE, taskKey, messageId: 'earlier', routing: 'digest', reason: 'new_time', messagedCeo: false, summary: 'Sara needs three more days.' }, Date.now() - 60_000);
      await f.handler.tryHandle(message('قولت لقسورة دا؟'));
      expect(f.store.getFollowUpThread(EMPLOYEE)).toMatchObject({ state: 'eta_committed', etaAt: eta });
      expect(f.store.latestReplySummaries().get(EMPLOYEE)).toBe('Sara needs three more days.');
      expect(f.sent.filter((s) => s.chatId === CEO)).toEqual([]);
      expect(f.sent.filter((s) => s.chatId === EMPLOYEE)).toHaveLength(1);
      const prompt = f.prompts.find((p) => p.includes('Write your next WhatsApp message')) ?? '';
      expect(prompt).toContain('Never say you have not told Kaswara');
    } finally {
      f.store.close();
    }
  });

  it('keeps the agreed time when a progress update names no new one', async () => {
    const f = followUpFixture('direct', { intent: 'general_update', ceoSummary: 'Sara is still on it.' });
    try {
      const eta = Date.now() + 3 * 24 * 60 * 60_000;
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000, lastEmployeeReplyAt: Date.now() - 60_000 });
      await f.handler.tryHandle(message('لسه شغالة عليه'));
      expect(f.store.getFollowUpThread(EMPLOYEE)).toMatchObject({ state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000 });
    } finally {
      f.store.close();
    }
  });
});

describe('a team member who moves their own deadline', () => {
  it('keeps the original deadline, asks the CEO to decide right away and pushes back', async () => {
    const f = followUpFixture('direct', { intent: 'eta_committed', etaMinutesFromNow: 5 * 24 * 60, asksCeo: true, ceoSummary: 'Sara now wants five days.' });
    try {
      const eta = Date.now() + 3 * 24 * 60 * 60_000;
      f.store.updateFollowUpThreadState(EMPLOYEE, { state: 'eta_committed', etaAt: eta, nextNudgeAt: eta + 30 * 60_000, lastEmployeeReplyAt: Date.now() - 60_000 });
      await f.handler.tryHandle(message('اسأل قسورة هل هو تمام مع ال 5 أيام؟'));
      expect(f.store.getFollowUpThread(EMPLOYEE)).toMatchObject({ state: 'eta_committed', etaAt: eta });
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason, r.messagedCeo])).toEqual([['decide', 'deadline_extension', true]]);
      const toCeo = f.sent.filter((s) => s.chatId === CEO).map((s) => s.text).join('\n');
      expect(toCeo).toContain('Sara now wants five days.');
      expect(toCeo).toContain('الميعاد الأصلي ماشي لحد ما توافق');
      const prompt = f.prompts.find((p) => p.includes('Write your next WhatsApp message')) ?? '';
      expect(prompt).toContain('Do not accept it');
      expect(prompt).toContain('you have raised it with Kaswara now');
    } finally {
      f.store.close();
    }
  });

  it('takes a question for the CEO to them right away', async () => {
    const f = followUpFixture('direct', { intent: 'general_update', asksCeo: true, ceoSummary: 'Sara asks whether the client wants the old logo.' });
    try {
      f.store.updateFollowUpThreadState(EMPLOYEE, { lastEmployeeReplyAt: Date.now() - 60_000 });
      await f.handler.tryHandle(message('اسأل قسورة العميل عايز اللوجو القديم ولا الجديد؟'));
      expect(f.store.listReplyRoutings(EMPLOYEE).map((r) => [r.routing, r.reason, r.messagedCeo])).toEqual([['decide', 'asks_ceo', true]]);
      const toCeo = f.sent.filter((s) => s.chatId === CEO).map((s) => s.text).join('\n');
      expect(toCeo).toContain('old logo');
      expect(toCeo).not.toContain('مد الميعاد');
    } finally {
      f.store.close();
    }
  });
});
