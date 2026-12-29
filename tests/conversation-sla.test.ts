import { afterAll, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { SqliteStore } from '../src/domain/db';
import {
  DEFAULT_SLA_SETTINGS,
  computeSlaDeadline,
  evaluateConversationSla,
  validateSlaSettingsPatch,
  type ConversationSlaSettings,
  type SlaEvaluationInput,
} from '../src/domain/conversation-sla';
import { ConversationSlaSweeper } from '../src/agent/conversation-sla-sweeper';
import { FollowUpAutopilot } from '../src/agent/team-coordinator/executive/followup-autopilot';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { Hono } from 'hono';
import { registerConversationSlaRoutes } from '../src/server/conversation-sla-routes';
import { zonedLocalToEpoch } from '../src/domain/zoned-time';
import { testDataDir } from './helpers/test-data-dir';

const MIN = 60_000;
const HOUR = 60 * MIN;
const dirs: string[] = [];

function freshDir(label: string): string {
  const dir = testDataDir(label);
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseSettings(overrides: Partial<ConversationSlaSettings> = {}): ConversationSlaSettings {
  return {
    ...DEFAULT_SLA_SETTINGS,
    enabled: true,
    pickupTargetMinutes: 15,
    firstResponseTargetMinutes: 30,
    resolutionTargetMinutes: 120,
    escalationTargetMinutes: 45,
    escalationStepMinutes: 30,
    expiryTargetMinutes: 240,
    maxEscalations: 2,
    maxNotificationsPerCycle: 4,
    timeZone: 'UTC',
    workingHours: null,
    ...overrides,
  };
}

function evalInput(overrides: Partial<SlaEvaluationInput> = {}): SlaEvaluationInput {
  const anchorAt = Date.UTC(2026, 5, 1, 10, 0);
  return {
    chatId: '201001234567@s.whatsapp.net',
    conversationStatus: 'pending',
    agentMode: 'human',
    assignee: undefined,
    hasPendingHeldDraft: false,
    lastCustomerMessageAt: anchorAt,
    lastCustomerMessageId: 'msg-cust-1',
    lastHumanReplyAt: undefined,
    existing: undefined,
    settings: baseSettings(),
    notificationsSentInCycle: 0,
    nowMs: anchorAt,
    autoResumeFlagEnabled: false,
    autoResumeKillSwitchActive: false,
    ...overrides,
  };
}

describe('SLA timezone deadline computation (#899)', () => {
  it('computes flat deadlines when working hours are unset', () => {
    const start = Date.UTC(2026, 5, 1, 10, 0);
    expect(computeSlaDeadline(start, 30, { timeZone: 'Africa/Cairo', workingHours: null })).toBe(start + 30 * MIN);
    expect(computeSlaDeadline(start, 0, { timeZone: 'UTC', workingHours: null })).toBeNull();
  });

  it('skips off-hours in the configured IANA timezone', () => {
    // 2026-06-01 16:30 in Africa/Cairo (UTC+3 during summer DST) with 09:00-17:00 working hours.
    const start = zonedLocalToEpoch('2026-06-01T16:30', 'Africa/Cairo');
    expect(start).not.toBeNull();
    const deadline = computeSlaDeadline(start ?? 0, 60, {
      timeZone: 'Africa/Cairo',
      workingHours: { startHour: 9, endHour: 17 },
    });
    // 30 minutes remain on June 1 (16:30-17:00), then 30 minutes on June 2 (09:00-09:30).
    const expected = zonedLocalToEpoch('2026-06-02T09:30', 'Africa/Cairo');
    expect(deadline).toBe(expected);
  });

  it('handles DST spring-forward transitions accurately in America/New_York', () => {
    // 2026-03-08 01:30 EST -> 02:00 jumps to 03:00 EDT. With 24h working hours (0-24 not needed; use 0-0 or 1-23),
    // 01:30 EST + 60 working minutes inside 00:00-23:00 lands at 03:30 EDT (only 60 real elapsed minutes!).
    const start = zonedLocalToEpoch('2026-03-08T01:30', 'America/New_York');
    expect(start).not.toBeNull();
    const deadline = computeSlaDeadline(start ?? 0, 60, {
      timeZone: 'America/New_York',
      workingHours: { startHour: 0, endHour: 23 },
    });
    const expected = zonedLocalToEpoch('2026-03-08T03:30', 'America/New_York');
    expect(deadline).toBe(expected);
  });

  it('validates settings patches strictly and rejects bad timezones or bounds', () => {
    expect(validateSlaSettingsPatch({ timeZone: 'Not/A_Zone' }).ok).toBe(false);
    expect(validateSlaSettingsPatch({ maxEscalations: -1 }).ok).toBe(false);
    expect(validateSlaSettingsPatch({ pickupTargetMinutes: 999_999 }).ok).toBe(false);
    expect(validateSlaSettingsPatch({ workingHours: { startHour: 24, endHour: 9 } }).ok).toBe(false);
    const valid = validateSlaSettingsPatch({
      timeZone: 'Africa/Cairo',
      pickupTargetMinutes: 10,
      autoResumeAutopilot: true,
      workingHours: { startHour: 9, endHour: 18 },
    });
    expect(valid.ok).toBe(true);
  });
});

describe('SLA anchor, extension, breach transitions, and auto-resume guards (#899)', () => {
  it('does not escalate when there is no outstanding customer question', () => {
    const start = Date.UTC(2026, 5, 1, 10, 0);
    const out = evaluateConversationSla(evalInput({
      lastCustomerMessageAt: undefined,
      lastCustomerMessageId: undefined,
      nowMs: start + 3 * HOUR,
    }));
    expect(out.state).not.toBeUndefined();
    expect(out.state?.escalationDueAt).toBeUndefined();
    expect(out.state?.escalationCount).toBe(0);
    expect(out.notifications.some((n) => n.rung === 'escalation')).toBe(false);
  });

  it('extends and suppresses escalation when a human already replied after the customer anchor', () => {
    const start = Date.UTC(2026, 5, 1, 10, 0);
    const initial = evaluateConversationSla(evalInput({ nowMs: start }));
    expect(initial.state?.escalationDueAt).toBe(start + 45 * MIN);

    // Human replies 10 minutes after the customer message, before escalation fires.
    const afterReply = evaluateConversationSla(evalInput({
      existing: initial.state,
      lastHumanReplyAt: start + 10 * MIN,
      nowMs: start + 90 * MIN,
    }));
    expect(afterReply.state?.escalationCount).toBe(0);
    expect(afterReply.state?.escalationDueAt).toBeUndefined();
    expect(afterReply.notifications.some((n) => n.rung === 'escalation')).toBe(false);
    expect(afterReply.notifications.some((n) => n.rung === 'first_response')).toBe(false);

    // A newer customer question re-anchors escalation from the new message time.
    const newMsgAt = start + 100 * MIN;
    const reanchored = evaluateConversationSla(evalInput({
      existing: afterReply.state,
      lastCustomerMessageAt: newMsgAt,
      lastCustomerMessageId: 'msg-cust-2',
      lastHumanReplyAt: start + 10 * MIN,
      nowMs: newMsgAt + 5 * MIN,
    }));
    expect(reanchored.state?.anchorMessageAt).toBe(newMsgAt);
    expect(reanchored.state?.escalationDueAt).toBe(newMsgAt + 45 * MIN);
    expect(reanchored.state?.escalationCount).toBe(0);
  });

  it('transitions through pickup -> first_response -> escalation -> resolution -> expiry and enforces caps', () => {
    const start = Date.UTC(2026, 5, 1, 10, 0);
    const s0 = evaluateConversationSla(evalInput({ nowMs: start }));
    expect(s0.state?.stage).toBe('ok');
    expect(s0.notifications).toHaveLength(0);

    const s1 = evaluateConversationSla(evalInput({ existing: s0.state, nowMs: start + 16 * MIN }));
    expect(s1.state?.stage).toBe('pickup_breached');
    expect(s1.state?.breaches).toContain('pickup');
    expect(s1.notifications.map((n) => n.rung)).toEqual(['pickup']);

    const s2 = evaluateConversationSla(evalInput({ existing: s1.state, nowMs: start + 31 * MIN }));
    expect(s2.state?.stage).toBe('first_response_breached');
    expect(s2.state?.breaches).toEqual(['pickup', 'first_response']);
    expect(s2.notifications.map((n) => n.rung)).toEqual(['first_response']);

    const s3 = evaluateConversationSla(evalInput({ existing: s2.state, nowMs: start + 46 * MIN }));
    expect(s3.state?.stage).toBe('escalated');
    expect(s3.state?.escalationCount).toBe(1);
    expect(s3.notifications.map((n) => n.rung)).toEqual(['escalation']);

    // Second escalation after escalationStepMinutes (30m) hits maxEscalations = 2.
    const s4 = evaluateConversationSla(evalInput({
      existing: s3.state,
      notificationsSentInCycle: 3,
      nowMs: start + 80 * MIN,
    }));
    expect(s4.state?.escalationCount).toBe(2);
    expect(s4.state?.escalationDueAt).toBeUndefined();
    expect(s4.notifications.map((n) => n.rung)).toEqual(['escalation']);

    // Further time past resolution & expiry: maxNotificationsPerCycle=4 caps extra notices.
    const s5 = evaluateConversationSla(evalInput({
      existing: s4.state,
      notificationsSentInCycle: 4,
      nowMs: start + 250 * MIN,
    }));
    expect(s5.state?.stage).toBe('expired');
    expect(s5.state?.breaches).toContain('resolution');
    expect(s5.state?.breaches).toContain('expiry');
    expect(s5.notifications).toHaveLength(0);
    expect(s5.shouldAutoResume).toBe(false);
  });

  it('auto-resumes autopilot only when setting, env flag are ON and kill switch is OFF', () => {
    const start = Date.UTC(2026, 5, 1, 10, 0);
    const expiredAt = start + 250 * MIN;
    const base = evaluateConversationSla(evalInput({ nowMs: start }));

    // Setting off, flag off -> no auto-resume.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: false }),
      autoResumeFlagEnabled: false,
    })).shouldAutoResume).toBe(false);

    // Setting on, flag off -> no auto-resume.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: true }),
      autoResumeFlagEnabled: false,
    })).shouldAutoResume).toBe(false);

    // Setting off, flag on -> no auto-resume.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: false }),
      autoResumeFlagEnabled: true,
    })).shouldAutoResume).toBe(false);

    // Both on, kill switch on (setting) -> no auto-resume.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: true, autoResumeKillSwitch: true }),
      autoResumeFlagEnabled: true,
    })).shouldAutoResume).toBe(false);

    // Both on, env kill switch on -> no auto-resume.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: true, autoResumeKillSwitch: false }),
      autoResumeFlagEnabled: true,
      autoResumeKillSwitchActive: true,
    })).shouldAutoResume).toBe(false);

    // Both on, kill switches off, mode human -> auto-resume allowed.
    expect(evaluateConversationSla(evalInput({
      existing: base.state,
      nowMs: expiredAt,
      settings: baseSettings({ autoResumeAutopilot: true, autoResumeKillSwitch: false }),
      autoResumeFlagEnabled: true,
      autoResumeKillSwitchActive: false,
    })).shouldAutoResume).toBe(true);
  });
});

describe('ConversationSlaSweeper idempotency, privacy, and zero customer sends (#899)', () => {
  const OWNER_CHAT = '201009998888@s.whatsapp.net';
  const CUSTOMER_CHAT = '201001234567@s.whatsapp.net';
  const SECRET_TEXT = 'my secret question about order 987654321';

  it('never notifies customers, never leaks phone/text, deduplicates repeated sweeps, and rides FollowUpAutopilot', async () => {
    const dir = freshDir('sla-sweep');
    const sqlite = new SqliteStore({ dbPath: `${dir}/fable_whatsapp.db` });
    const ceoSettings = new CeoExecutiveSettingsStore(dir);
    ceoSettings.updateSettings({ ceoPhone: '+201009998888' });
    const slaStore = sqlite.getConversationSlaStore();
    slaStore.saveSettings({
      enabled: true,
      pickupTargetMinutes: 10,
      firstResponseTargetMinutes: 20,
      resolutionTargetMinutes: 60,
      escalationTargetMinutes: 30,
      escalationStepMinutes: 30,
      expiryTargetMinutes: 120,
      maxEscalations: 2,
      maxNotificationsPerCycle: 5,
      timeZone: 'UTC',
      workingHours: null,
      autoResumeAutopilot: false,
    });

    const t0 = Date.UTC(2026, 5, 1, 10, 0);
    sqlite.saveChat({
      id: CUSTOMER_CHAT,
      name: 'Secret Customer',
      phoneNumber: '+201001234567',
      unreadCount: 1,
      lastMessage: SECRET_TEXT,
      lastTimestamp: t0,
      isGroup: false,
      agentMode: 'human',
      conversationStatus: 'pending',
    });
    sqlite.saveMessage({
      id: 'cust-m1',
      chatId: CUSTOMER_CHAT,
      sender: CUSTOMER_CHAT,
      text: SECRET_TEXT,
      timestamp: t0,
      isFromMe: false,
      type: 'text',
    });

    const sent: Array<{ chatId: string; text: string; logicalId: string }> = [];
    const logs: string[] = [];
    const sseEvents: string[] = [];
    const sweeper = new ConversationSlaSweeper({
      slaStore,
      setChatMode: (chatId, mode) => sqlite.setChatMode(chatId, mode),
      notify: async (chatId, text, logicalId) => {
        sent.push({ chatId, text, logicalId });
      },
      getOwnerChatId: () => OWNER_CHAT,
      resolveRosterChatId: () => null,
      publishSse: (event) => sseEvents.push(event),
      defaultTimeZone: () => ceoSettings.getSettings().timeZone,
      logSink: (line) => logs.push(line),
      autoResumeFlagEnabled: () => false,
      autoResumeKillSwitchActive: () => false,
    });

    // First tick at t0 starts the clock with no breaches yet.
    const r0 = await sweeper.sweep(t0);
    expect(r0.evaluated).toBe(1);
    expect(r0.notified).toBe(0);
    expect(sent).toHaveLength(0);

    // Tick at t0 + 35m breaches pickup, first_response, and fires escalation #1.
    const r1 = await sweeper.sweep(t0 + 35 * MIN);
    expect(r1.breached).toBe(1);
    expect(r1.escalated).toBe(1);
    expect(r1.notified).toBe(3);
    expect(sent.every((m) => m.chatId === OWNER_CHAT)).toBe(true);
    expect(sent.some((m) => m.chatId === CUSTOMER_CHAT)).toBe(false);
    expect(new Set(sent.map((m) => m.logicalId)).size).toBe(3);

    // Privacy check: zero raw phone digits or raw customer text in notifications or logs.
    for (const msg of sent) {
      expect(msg.text).not.toContain('201001234567');
      expect(msg.text).not.toContain(SECRET_TEXT);
    }
    for (const line of logs) {
      expect(line).not.toContain('201001234567');
      expect(line).not.toContain(SECRET_TEXT);
    }

    // Repeated sweep at the exact same timestamp sends zero duplicates.
    const r2 = await sweeper.sweep(t0 + 35 * MIN);
    expect(r2.notified).toBe(0);
    expect(sent).toHaveLength(3);

    // Ride FollowUpAutopilot tick past expiry -> flag off means agent_mode stays 'human'.
    const autopilot = new FollowUpAutopilot({
      store: ceoSettings,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' },
      sendDirectMessage: async () => {},
      publishSse: () => {},
      slaDeadlines: { sweep: (nowMs) => sweeper.sweep(nowMs) },
    });
    await autopilot.tick(t0 + 130 * MIN);
    expect(sqlite.getChat(CUSTOMER_CHAT)?.agentMode).toBe('human');
    expect(slaStore.getState(CUSTOMER_CHAT)?.stage).toBe('expired');
    expect(slaStore.getState(CUSTOMER_CHAT)?.autoResumedAt).toBeUndefined();
    expect(sseEvents).toContain('chat_updated');

    sqlite.close();
    ceoSettings.close();
  });

  it('closes SLA state cleanly when a conversation is resolved and stops further escalations', async () => {
    const dir = freshDir('sla-resolve');
    const sqlite = new SqliteStore({ dbPath: `${dir}/fable_whatsapp.db` });
    const slaStore = sqlite.getConversationSlaStore();
    slaStore.saveSettings({
      enabled: true,
      pickupTargetMinutes: 5,
      firstResponseTargetMinutes: 10,
      escalationTargetMinutes: 15,
      resolutionTargetMinutes: 60,
      expiryTargetMinutes: 120,
      timeZone: 'UTC',
      workingHours: null,
    });
    const t0 = Date.UTC(2026, 5, 1, 10, 0);
    sqlite.saveChat({
      id: CUSTOMER_CHAT,
      name: 'Resolving Customer',
      unreadCount: 0,
      isGroup: false,
      agentMode: 'human',
      conversationStatus: 'pending',
    });
    sqlite.saveMessage({
      id: 'cust-r1',
      chatId: CUSTOMER_CHAT,
      sender: CUSTOMER_CHAT,
      text: 'help please',
      timestamp: t0,
      isFromMe: false,
      type: 'text',
    });
    const sent: string[] = [];
    const sweeper = new ConversationSlaSweeper({
      slaStore,
      setChatMode: (chatId, mode) => sqlite.setChatMode(chatId, mode),
      notify: async (_chatId, _text, logicalId) => { sent.push(logicalId); },
      getOwnerChatId: () => OWNER_CHAT,
      resolveRosterChatId: () => null,
      publishSse: () => {},
      defaultTimeZone: () => 'UTC',
      logSink: () => {},
      autoResumeFlagEnabled: () => false,
      autoResumeKillSwitchActive: () => false,
    });
    await sweeper.sweep(t0);
    sqlite.setConversationStatus(CUSTOMER_CHAT, 'resolved', 'owner', t0 + 2 * MIN);
    await sweeper.sweep(t0 + 2 * HOUR);
    expect(sent).toHaveLength(0);
    expect(slaStore.getState(CUSTOMER_CHAT)?.resolvedAt).toBe(t0 + 2 * HOUR);

    sqlite.close();
  });

  it('serves /api/sla/* routes, rejects invalid settings, and cleans up SLA rows on chat delete', async () => {
    const dir = freshDir('sla-routes');
    const sqlite = new SqliteStore({ dbPath: `${dir}/fable_whatsapp.db` });
    const slaStore = sqlite.getConversationSlaStore();
    const sweeper = new ConversationSlaSweeper({
      slaStore,
      setChatMode: (chatId, mode) => sqlite.setChatMode(chatId, mode),
      notify: async () => {},
      getOwnerChatId: () => OWNER_CHAT,
      resolveRosterChatId: () => null,
      publishSse: () => {},
      defaultTimeZone: () => 'UTC',
      logSink: () => {},
      autoResumeFlagEnabled: () => false,
      autoResumeKillSwitchActive: () => false,
    });
    const app = new Hono();
    registerConversationSlaRoutes(app, {
      memoryStore: { getConversationSlaStore: () => slaStore },
      slaSweeper: sweeper,
    });

    const getInitial = await app.request('/api/sla/settings');
    expect(getInitial.status).toBe(200);
    const initialBody: unknown = await getInitial.json();
    expect(initialBody).toMatchObject({
      settings: { enabled: false, autoResumeAutopilot: false },
      flags: { envAutoResumeEnabled: false },
    });

    const bad = await app.request('/api/sla/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeZone: 'Mars/Olympus' }),
    });
    expect(bad.status).toBe(400);

    const ok = await app.request('/api/sla/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, pickupTargetMinutes: 5, timeZone: 'Africa/Cairo' }),
    });
    expect(ok.status).toBe(200);

    sqlite.saveChat({
      id: CUSTOMER_CHAT,
      name: 'Route Customer',
      unreadCount: 0,
      isGroup: false,
      agentMode: 'human',
      conversationStatus: 'pending',
    });
    const sweepRes = await app.request('/api/sla/sweep', { method: 'POST' });
    expect(sweepRes.status).toBe(200);
    expect(slaStore.getState(CUSTOMER_CHAT)).not.toBeUndefined();

    const oneRes = await app.request(`/api/chats/${encodeURIComponent(CUSTOMER_CHAT)}/sla`);
    expect(oneRes.status).toBe(200);

    sqlite.deleteChat(CUSTOMER_CHAT);
    expect(slaStore.getState(CUSTOMER_CHAT)).toBeUndefined();
    sqlite.close();
  });
});
