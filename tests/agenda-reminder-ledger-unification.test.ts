import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { parseReminderChannels } from '../src/agenda/reminder-channels';
import { ReminderStore } from '../src/agenda/reminder-deliveries';
import { SendLedger } from '../src/domain/send-ledger';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { ProactiveCoordinator } from '../src/agent/proactive-coordinator';
import { ProactiveIntelligenceStore } from '../src/agent/proactive-intelligence-store';

// #461 remainder: WhatsApp reminder ledger unification. The agenda delivery
// ledger owns scheduling/suppression state for every channel including
// WhatsApp; the SendLedger owns send state. A WhatsApp reminder delivery row
// links to its SendLedger intent by deterministic source identity, so a
// duplicate tick or a restart mid-send can never double-send, and an
// uncertain send surfaces as an honest uncertain state instead of a retry.

const now = Date.parse('2026-12-21T08:00:00Z');

/** Unwrap a fixture value that must exist; a missing one fails the test loudly. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected fixture value');
  return value;
}
const mins = 60_000;
const known = '201111222333@s.whatsapp.net';
const baseSchedule = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 0: [{ start: '08:00', end: '20:00' }], 1: [{ start: '08:00', end: '20:00' }],
    2: [{ start: '08:00', end: '20:00' }], 3: [{ start: '08:00', end: '20:00' }],
    4: [{ start: '08:00', end: '20:00' }], 5: [{ start: '08:00', end: '20:00' }],
    6: [{ start: '08:00', end: '20:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 7,
};

/** A WhatsApp port backed by the real SendLedger, with a scriptable transport. */
function ledgerPort(db: Database, script: { outcomes: Array<'accepted' | 'failed' | 'crash'> }) {
  const ledger = new SendLedger(db);
  const transportCalls: Array<{ chatId: string; text: string }> = [];
  const snapshot = (intentId: string) => {
    const intent = ledger.getIntent(intentId);
    return intent ? { intentId: intent.id, state: intent.state, nativeMessageId: intent.nativeMessageId ?? null } : undefined;
  };
  const port = {
    submit: async (input: { deliveryId: string; chatId: string; text: string; revision: number; expiresAtMs: number; nowMs: number }) => {
      const { intent } = ledger.createIntentWithStatus({
        sourceKind: 'autopilot', sourceId: input.deliveryId, sourceRevision: input.revision,
        actionKind: 'text', chatId: input.chatId, text: input.text,
        policyRevision: 1, expiresAt: input.expiresAtMs,
      }, input.nowMs);
      if (intent.state !== 'queued') return must(snapshot(intent.id));
      const claimed = ledger.claim(intent.id, 'test-worker', input.nowMs, 1_000);
      if (!claimed) return must(snapshot(intent.id));
      const outcome = script.outcomes.shift() ?? 'accepted';
      if (outcome === 'crash') {
        // Process died after the claim: the attempt stays 'attempting' with
        // an expiring lease; recovery will mark it uncertain.
        return must(snapshot(intent.id));
      }
      transportCalls.push({ chatId: input.chatId, text: input.text });
      if (outcome === 'accepted') {
        ledger.accepted(intent.id, claimed.attempt.id, `wamid-${intent.id.slice(0, 8)}`, input.nowMs);
      } else {
        ledger.failAttempt(intent.id, claimed.attempt.id, 'transport_rejected', input.nowMs);
      }
      return must(snapshot(intent.id));
    },
    lookupBySource: (input: { deliveryId: string; revision: number }) => {
      const intent = ledger.getBySource({
        sourceKind: 'autopilot', sourceId: input.deliveryId, sourceRevision: input.revision, actionKind: 'text',
      });
      return intent ? snapshot(intent.id) : undefined;
    },
    lookupById: (intentId: string) => snapshot(intentId),
  };
  return { ledger, port, transportCalls };
}

function harness(opts: {
  outcomes?: Array<'accepted' | 'failed' | 'crash'>;
  withPort?: boolean;
  optedOut?: boolean;
  channels?: unknown;
  legacy?: () => { state: 'sent'; intentId: string | null } | { state: 'draft_pending' } | { state: 'none' };
} = {}) {
  const db = new Database(':memory:');
  let clock = now;
  const { ledger, port, transportCalls } = ledgerPort(db, { outcomes: opts.outcomes ?? [] });
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => clock, {
    env: {},
    isContactOptedOut: () => opts.optedOut === true,
    contactLocale: () => 'en',
    ...(opts.withPort === false ? {} : { whatsappReminder: port }),
    ...(opts.legacy ? { legacyWhatsAppReminder: () => must(opts.legacy)() } : {}),
  });
  expect(agenda.configure({ ...baseSchedule, reminderChannels: opts.channels ?? null })).toBe(true);
  return {
    agenda, ledger, transportCalls, db,
    setNow: (ms: number) => { clock = ms; },
    book: async () => {
      const held = await agenda.holdVerified({
        serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 26 * 60 * mins,
      });
      if (!held.appointment) throw new Error('hold failed');
      const confirmed = await agenda.confirmVerified(held.appointment.id);
      if (!confirmed.appointment) throw new Error('confirm failed');
      return confirmed.appointment.id;
    },
    whatsappRow: () => agenda.listReminderDeliveries().find(d => d.channel === 'whatsapp'),
  };
}

// --- config -----------------------------------------------------------------

test('whatsapp channel config: defaults on, explicit off parses, malformed refuses whole', () => {
  expect(parseReminderChannels({ leadMinutes: [60], email: true, sms: false }))
    .toEqual({ ok: true, value: { leadMinutes: [60], email: true, sms: false, whatsapp: true } });
  expect(parseReminderChannels({ leadMinutes: [60], email: false, sms: false, whatsapp: false }))
    .toEqual({ ok: true, value: { leadMinutes: [60], email: false, sms: false, whatsapp: false } });
  expect(parseReminderChannels({ leadMinutes: [60], email: false, sms: false, whatsapp: true }).ok).toBe(true);
  expect(parseReminderChannels({ leadMinutes: [], email: false, sms: false, whatsapp: true }).ok).toBe(false); // whatsapp on, no lead
  expect(parseReminderChannels({ leadMinutes: [60], email: false, sms: false, whatsapp: 'yes' }).ok).toBe(false);
  expect(parseReminderChannels({ leadMinutes: [60], email: false, sms: false, whatsapp: true, extra: 1 }).ok).toBe(false);
});

// --- unified dispatch ---------------------------------------------------------

test('whatsapp reminder: agenda row links a SendLedger intent and settles sent', async () => {
  const h = harness();
  const id = await h.book(); // starts 26h out; default 1440m lead due at +2h
  h.setNow(now + 60 * mins);
  await h.agenda.tick(now + 60 * mins);
  expect(h.agenda.listReminderDeliveries()).toEqual([]);
  h.setNow(now + 2 * 60 * mins);
  const summary = await h.agenda.tick(now + 2 * 60 * mins);
  expect(summary.remindersSent).toBe(1);
  const row = h.whatsappRow();
  expect(row?.reservationId).toBe(id);
  expect(row?.leadMinutes).toBe(1440);
  expect(row?.state).toBe('sent');
  expect(row?.sendIntentId).toBeTruthy();
  expect(row?.sendRevision).toBe(1);
  expect(row?.unifiedState).toBe('sent');
  expect(row?.sendState).toBe('accepted');
  expect(row?.nativeMessageId).toStartWith('wamid-');
  // Deterministic source parity: the intent is keyed by the delivery id.
  const intent = h.ledger.getBySource({
    sourceKind: 'autopilot', sourceId: must(row).id, sourceRevision: 1, actionKind: 'text',
  });
  expect(intent?.id).toBe(must(row?.sendIntentId));
  expect(intent?.chatId).toBe(known);
  expect(h.transportCalls).toHaveLength(1);
  expect(h.transportCalls[0]?.text).toContain('consult');
});

test('duplicate tick never double-sends: one intent, one transport call', async () => {
  const h = harness();
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  await h.agenda.tick(now + 3 * 60 * mins);
  expect(h.transportCalls).toHaveLength(1);
  expect(h.agenda.listReminderDeliveries().filter(d => d.channel === 'whatsapp')).toHaveLength(1);
  expect(h.whatsappRow()?.state).toBe('sent');
});

test('restart mid-send: interrupted attempt reconciles to honest uncertain, never resends', async () => {
  const h = harness({ outcomes: ['crash'] });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  const row = h.whatsappRow();
  expect(row?.sendIntentId).toBeTruthy();
  expect(row?.state).toBe('pending'); // send in flight; agenda does not claim sent
  expect(row?.unifiedState).toBe('sending');
  // Process restarts after the lease expires: the ledger marks it uncertain.
  h.ledger.recoverInterrupted(now + 2 * 60 * mins + 2_000);
  h.setNow(now + 3 * 60 * mins);
  await h.agenda.tick(now + 3 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('uncertain');
  expect(h.whatsappRow()?.unifiedState).toBe('uncertain');
  expect(h.whatsappRow()?.lastError).toBe('send_uncertain');
  // Later ticks never resend an uncertain reminder.
  await h.agenda.tick(now + 4 * 60 * mins);
  expect(h.transportCalls).toHaveLength(0);
  expect(h.whatsappRow()?.state).toBe('uncertain');
  // A late transport acceptance resolves uncertainty to sent.
  const intent = must(h.ledger.getIntent(must(row?.sendIntentId)));
  expect(intent.state).toBe('uncertain');
  const attemptId = must(h.ledger.getAttempts(intent.id)[0]).id;
  h.ledger.accepted(intent.id, attemptId, 'wamid-late', now + 5 * 60 * mins);
  h.setNow(now + 5 * 60 * mins);
  await h.agenda.tick(now + 5 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('sent');
  expect(h.whatsappRow()?.nativeMessageId).toBe('wamid-late');
});

test('failed send retries on the ladder with a fresh deterministic revision', async () => {
  const h = harness({ outcomes: ['failed', 'accepted'] });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('failed');
  expect(h.whatsappRow()?.attempts).toBe(1);
  expect(h.whatsappRow()?.sendRevision).toBe(1);
  const retryAt = h.whatsappRow()?.nextAttemptMs ?? 0;
  expect(retryAt).toBeGreaterThan(now + 2 * 60 * mins);
  h.setNow(retryAt + 1);
  await h.agenda.tick(retryAt + 1);
  expect(h.whatsappRow()?.state).toBe('sent');
  expect(h.whatsappRow()?.sendRevision).toBe(2);
  expect(h.transportCalls).toHaveLength(2);
  const rev2 = h.ledger.getBySource({
    sourceKind: 'autopilot', sourceId: must(h.whatsappRow()).id, sourceRevision: 2, actionKind: 'text',
  });
  expect(rev2?.state).toBe('accepted');
});

test('whatsapp toggle off creates no whatsapp rows; global opt-out suppresses', async () => {
  const off = harness({ channels: { leadMinutes: [60], email: false, sms: false, whatsapp: false } });
  await off.book();
  off.setNow(now + 25 * 60 * mins);
  await off.agenda.tick(now + 25 * 60 * mins);
  expect(off.agenda.listReminderDeliveries()).toEqual([]);
  expect(off.transportCalls).toHaveLength(0);

  const opted = harness({ optedOut: true });
  await opted.book();
  opted.setNow(now + 2 * 60 * mins);
  await opted.agenda.tick(now + 2 * 60 * mins);
  expect(opted.whatsappRow()?.state).toBe('suppressed');
  expect(opted.whatsappRow()?.sendIntentId).toBeNull();
  expect(opted.transportCalls).toHaveLength(0);
});

test('no whatsapp port wired settles unconfigured instead of dropping', async () => {
  const h = harness({ withPort: false });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('unconfigured');
  expect(h.whatsappRow()?.lastError).toBe('whatsapp_unconfigured');
  expect(h.agenda.reminderStatus().whatsappConfigured).toBe(false);
});

// --- legacy backfill ------------------------------------------------------------

test('legacy proactive send backfills as sent without a second send', async () => {
  const h = harness({ legacy: () => ({ state: 'sent', intentId: 'legacy-intent-1' }) });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('sent');
  expect(h.whatsappRow()?.lastError).toBe('legacy_proactive');
  expect(h.whatsappRow()?.sendIntentId).toBe('legacy-intent-1');
  expect(h.transportCalls).toHaveLength(0);
});

test('legacy draft pending holds the row; dropped draft releases it to send', async () => {
  let legacyState: 'draft_pending' | 'none' = 'draft_pending';
  const h = harness({ legacy: () => (legacyState === 'draft_pending' ? { state: 'draft_pending' } : { state: 'none' }) });
  await h.book();
  h.setNow(now + 2 * 60 * mins);
  await h.agenda.tick(now + 2 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('held');
  expect(h.transportCalls).toHaveLength(0);
  legacyState = 'none'; // owner rejected the draft
  h.setNow(now + 3 * 60 * mins);
  await h.agenda.tick(now + 3 * 60 * mins);
  expect(h.whatsappRow()?.state).toBe('sent');
  expect(h.transportCalls).toHaveLength(1);
});

// --- store migration --------------------------------------------------------------

test('migration v3 preserves v2 rows and admits whatsapp deliveries with send links', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE schema_migrations (store TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (store, version));
    INSERT INTO schema_migrations VALUES ('agenda.reminders', 1, 'reminder_channels', 0), ('agenda.reminders', 2, 'reminder_optout_ingestion', 0);
    CREATE TABLE agenda_reminder_transports (brand_id TEXT NOT NULL PRIMARY KEY, config TEXT NOT NULL, updated_at_ms INTEGER NOT NULL) STRICT;
    CREATE TABLE agenda_reminder_contacts (brand_id TEXT NOT NULL, contact_id TEXT NOT NULL, email TEXT, sms_phone TEXT, locale TEXT, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (brand_id, contact_id)) STRICT;
    CREATE TABLE agenda_reminder_suppressions (brand_id TEXT NOT NULL, channel TEXT NOT NULL, address TEXT NOT NULL, reason TEXT, source TEXT NOT NULL DEFAULT 'owner', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER, PRIMARY KEY (brand_id, channel, address)) STRICT;
    CREATE TABLE agenda_reminder_deliveries (
      brand_id TEXT NOT NULL, id TEXT NOT NULL, reservation_id TEXT NOT NULL, contact_id TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('email', 'sms')), lead_min INTEGER NOT NULL, start_ms INTEGER NOT NULL,
      address TEXT, state TEXT NOT NULL CHECK(state IN ('pending','sent','failed','dead','suppressed','unconfigured','no_address','skipped_cancelled','missed')),
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_ms INTEGER, last_error TEXT,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (brand_id, id)) STRICT;
    CREATE TABLE agenda_reminder_optout_events (brand_id TEXT NOT NULL, id TEXT NOT NULL, channel TEXT NOT NULL, address TEXT NOT NULL, action TEXT NOT NULL, source TEXT NOT NULL, keyword TEXT, provider_message_id TEXT, created_at_ms INTEGER NOT NULL, PRIMARY KEY (brand_id, id)) STRICT;
    INSERT INTO agenda_reminder_deliveries VALUES ('b1', 'rem:r1:1000:email:60', 'r1', 'c1', 'email', 60, 1000, 'a@example.test', 'sent', 1, NULL, NULL, 10, 20);
  `);
  const store = new ReminderStore(db);
  const legacy = store.getDelivery('b1', 'rem:r1:1000:email:60');
  expect(legacy?.state).toBe('sent');
  expect(legacy?.sendIntentId).toBeNull();
  const wa = store.ensureDelivery('b1', {
    reservationId: 'r1', contactId: 'c1', channel: 'whatsapp', leadMinutes: 1440, startMs: 1000,
  }, 30);
  expect(wa.channel).toBe('whatsapp');
  expect(store.linkSendIntent('b1', wa.id, 'intent-9', 1, 40)?.sendIntentId).toBe('intent-9');
  expect(store.getDelivery('b1', wa.id)?.sendRevision).toBe(1);
});

// --- send service -------------------------------------------------------------------

test('sendSystemText sends a transactional text without the autopilot chat-mode gate', async () => {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  try {
    const sent: string[] = [];
    const service = new SendIntentService({
      memoryStore: memory,
      sendText: async (_chatId, text) => { sent.push(text); return { messageId: 'sys-1' }; },
    });
    // Chat is not in autopilot mode; a transactional reminder still sends.
    const result = await service.sendSystemText({
      sourceKind: 'autopilot', sourceId: 'rem:r1:1000:whatsapp:1440', sourceRevision: 1,
      actionKind: 'text', chatId: known, text: 'reminder', policyRevision: 1,
    });
    expect(result.intent.state).toBe('accepted');
    const replay = await service.sendSystemText({
      sourceKind: 'autopilot', sourceId: 'rem:r1:1000:whatsapp:1440', sourceRevision: 1,
      actionKind: 'text', chatId: known, text: 'reminder', policyRevision: 1,
    });
    expect(replay.intent.id).toBe(result.intent.id);
    expect(sent).toHaveLength(1);
  } finally {
    memory.close();
  }
});

// --- proactive stand-down ---------------------------------------------------------------

test('proactive coordinator stands down reservation reminders when the agenda ledger owns them', async () => {
  const store = new ProactiveIntelligenceStore({ dbPath: ':memory:' });
  const drafts: string[] = [];
  const coordinator = new ProactiveCoordinator({
    brandId: 'owner-brand',
    store,
    memoryStore: {
      listChats: () => [{
        id: known, name: 'Customer', lastMessage: 'hi', lastTimestamp: now,
        unreadCount: 0, isGroup: false, agentMode: 'copilot' as const,
      }],
      getPendingDrafts: () => [],
      saveDraft: (draft: { id: string }) => { drafts.push(draft.id); },
      getChat: () => undefined,
    },
    agendaReservations: {
      listUpcoming: () => [{
        id: 'r1', brandId: 'owner-brand', serviceId: 'consult', providerId: 'p1', contactId: known,
        startMs: now + 2 * 60 * mins, endMs: now + 2 * 60 * mins + 30 * mins,
        bufferBeforeMin: 0, bufferAfterMin: 0, holdExpiresAtMs: now,
        status: 'confirmed' as const, syncState: 'none' as const, externalEventId: null,
        syncAttempts: 0, outcomeAtMs: null, meetingState: 'none' as const, meetingUrl: null,
      }],
      listNoShows: () => [],
    },
    agendaOwnsWhatsAppReminders: true,
  });
  const result = await coordinator.runSweep(now);
  expect(result.detectedCount).toBe(0);
  expect(drafts).toEqual([]);
  expect(store.listOpportunities('owner-brand', { limit: 10 })).toEqual([]);
});
