import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { OwnerAgenda } from '../src/agenda/owner-agenda';
import { parseReminderTransports } from '../src/agenda/reminder-channels';
import {
  planWhatsAppReminderRoute, validateReminderTemplateConfig,
} from '../src/agenda/reminder-template';
import { SendLedger } from '../src/domain/send-ledger';

// #461 remainder (named exclusions in #673): WhatsApp reminder test-send and
// Meta template reminder sends. Out-of-24h-window WhatsApp reminders on the
// Meta transport fall back to an owner-configured approved template
// (registry-validated at save, re-verified at dispatch per #666); anything
// unapproved holds with a named reason instead of burning retries. The
// owner test-send proves the WhatsApp channel to the owner's own number
// only, through the same unified ledger, rate-limited, never to customers.

const now = Date.parse('2026-12-21T08:00:00Z');
const mins = 60_000;
const DAY = 24 * 60 * mins;
const known = '201111222333@s.whatsapp.net';
const ownerNumber = '201999888777';
const ownerChat = `${ownerNumber}@s.whatsapp.net`;

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected fixture value');
  return value;
}

const baseSchedule = {
  serviceId: 'consult', providerId: 'p1', durationMin: 30, timeZone: 'UTC',
  weekly: { 0: [{ start: '08:00', end: '20:00' }], 1: [{ start: '08:00', end: '20:00' }],
    2: [{ start: '08:00', end: '20:00' }], 3: [{ start: '08:00', end: '20:00' }],
    4: [{ start: '08:00', end: '20:00' }], 5: [{ start: '08:00', end: '20:00' }],
    6: [{ start: '08:00', end: '20:00' }] }, exceptions: [],
  slotStepMin: 30, bufferBeforeMin: 0, bufferAfterMin: 10, minLeadMin: 0, horizonDays: 7,
};

interface RegistryEntry {
  status: 'approved' | 'pending' | 'rejected' | 'paused' | 'disabled' | 'unknown';
  missing?: boolean;
  bodyVariableCount?: number;
  headerVariableCount?: number;
  headerFormat?: string;
  urlButtonVariable?: boolean;
}

const approvedEntry: RegistryEntry = { status: 'approved', bodyVariableCount: 3 };

function templatePort(db: Database, opts: {
  transportKind: 'baileys' | 'meta-cloud';
  lastInboundAtMs: number;
  registry: Map<string, RegistryEntry>;
  templateOutcomes?: Array<'accepted' | 'policy_denied' | 'failed'>;
}) {
  const ledger = new SendLedger(db);
  const textCalls: Array<{ chatId: string; text: string }> = [];
  const templateCalls: Array<{ chatId: string; name: string; params: string[] }> = [];
  const snapshot = (intentId: string) => {
    const intent = ledger.getIntent(intentId);
    if (!intent) return undefined;
    const policyDenied = ledger.getEvents(intentId).some(e => e.reason === 'template_policy_denied');
    return {
      intentId: intent.id, state: intent.state,
      nativeMessageId: intent.nativeMessageId ?? null, policyDenied,
      route: intent.actionKind === 'template' ? 'template' as const : 'text' as const,
    };
  };
  const settle = (intentId: string, outcome: 'accepted' | 'policy_denied' | 'failed', at: number) => {
    const claimed = ledger.claim(intentId, 'test-worker', at, 1_000);
    if (!claimed) return must(snapshot(intentId));
    if (outcome === 'accepted') {
      ledger.accepted(intentId, claimed.attempt.id, `wamid-${intentId.slice(0, 8)}`, at);
    } else {
      ledger.failAttempt(intentId, claimed.attempt.id,
        outcome === 'policy_denied' ? 'template_policy_denied' : 'transport_rejected', at);
    }
    return must(snapshot(intentId));
  };
  const port = {
    transportKind: opts.transportKind,
    lastInboundAtMs: () => opts.lastInboundAtMs,
    templateRegistry: (name: string, languageCode: string) =>
      opts.registry.get(`${name}:${languageCode}`),
    submit: async (input: { deliveryId: string; chatId: string; text: string; revision: number; expiresAtMs: number; nowMs: number }) => {
      const { intent } = ledger.createIntentWithStatus({
        sourceKind: 'autopilot', sourceId: input.deliveryId, sourceRevision: input.revision,
        actionKind: 'text', chatId: input.chatId, text: input.text,
        policyRevision: 1, expiresAt: input.expiresAtMs, transactional: true,
      }, input.nowMs);
      if (intent.state !== 'queued') return must(snapshot(intent.id));
      textCalls.push({ chatId: input.chatId, text: input.text });
      return settle(intent.id, 'accepted', input.nowMs);
    },
    submitTemplate: async (input: {
      deliveryId: string; chatId: string; text: string; revision: number;
      expiresAtMs: number; nowMs: number;
      template: { name: string; languageCode: string; components?: Array<{ type: 'body'; parameters: Array<{ type: 'text'; text: string }> }> };
    }) => {
      const { intent } = ledger.createIntentWithStatus({
        sourceKind: 'autopilot', sourceId: input.deliveryId, sourceRevision: input.revision,
        actionKind: 'template', chatId: input.chatId, text: input.text,
        policyRevision: 1,
        // Template intents cap at a 1h TTL; production wiring caps the same way.
        expiresAt: Math.min(input.expiresAtMs, input.nowMs + 55 * mins),
        recipientBinding: {
          brandId: 'owner-brand', jid: input.chatId, aliasId: 'alias-1',
          rawContactId: input.chatId, contactId: input.chatId, identityVersion: 1,
        },
        template: input.template,
        templateEligibility: {
          consentRef: `agenda-booking:${input.deliveryId}`, optedInAtMs: input.nowMs - mins,
          sourceWorkflowId: 'agenda-reminder', relevanceVerifiedAtMs: input.nowMs,
          quietHours: { from: 0, to: 0, timeZone: 'UTC' },
        },
      }, input.nowMs);
      if (intent.state !== 'queued') return must(snapshot(intent.id));
      const params = input.template.components?.[0]?.parameters.map(p => p.text) ?? [];
      templateCalls.push({ chatId: input.chatId, name: input.template.name, params });
      return settle(intent.id, opts.templateOutcomes?.shift() ?? 'accepted', input.nowMs);
    },
    lookupBySource: (input: { deliveryId: string; revision: number }) => {
      for (const actionKind of ['template', 'text'] as const) {
        const intent = ledger.getBySource({
          sourceKind: 'autopilot', sourceId: input.deliveryId, sourceRevision: input.revision, actionKind,
        });
        if (intent) return snapshot(intent.id);
      }
      return undefined;
    },
    lookupById: (intentId: string) => snapshot(intentId),
  };
  return { ledger, port, textCalls, templateCalls };
}

function harness(opts: {
  transportKind?: 'baileys' | 'meta-cloud';
  lastInboundAtMs?: number;
  registry?: Map<string, RegistryEntry>;
  templateOutcomes?: Array<'accepted' | 'policy_denied' | 'failed'>;
  optedOut?: boolean;
} = {}) {
  const db = new Database(':memory:');
  let clock = now;
  const registry = opts.registry ?? new Map([['appt_reminder:en_US', approvedEntry]]);
  const { ledger, port, textCalls, templateCalls } = templatePort(db, {
    transportKind: opts.transportKind ?? 'meta-cloud',
    lastInboundAtMs: opts.lastInboundAtMs ?? now - 2 * DAY,
    registry,
    templateOutcomes: opts.templateOutcomes,
  });
  const agenda = new OwnerAgenda(db, 'owner-brand', id => id === known, () => clock, {
    env: {},
    isContactOptedOut: () => opts.optedOut === true,
    contactLocale: () => 'en',
    contactName: () => 'Mona',
    whatsappReminder: port,
  });
  expect(agenda.configure({ ...baseSchedule, reminderChannels: null })).toBe(true);
  return {
    agenda, ledger, textCalls, templateCalls, registry, db,
    setNow: (ms: number) => { clock = ms; },
    book: async () => {
      const held = await agenda.holdVerified({
        serviceId: 'consult', providerId: 'p1', contactId: known, startMs: now + 26 * 60 * mins,
      });
      if (!held.appointment) throw new Error('hold failed');
      const confirmed = await agenda.confirmVerified(held.appointment.id);
      if (!confirmed.appointment) throw new Error('confirm failed');
      clock = now + 121 * mins; // 24h lead is due (start = now+26h)
      return confirmed.appointment.id;
    },
    whatsappRow: () => agenda.listReminderDeliveries().find(d => d.channel === 'whatsapp' && d.kind === 'reminder'),
    configureTemplate: () => agenda.configureReminderTransportsDetailed({
      smtp: null, smsWebhook: null, optout: null,
      whatsappTemplate: { name: 'appt_reminder', languageCode: 'en_US', bindings: ['name', 'service', 'start'] },
      whatsappTestNumber: ownerNumber,
    }),
  };
}

// --- pure planner -------------------------------------------------------------

test('window planner: exactly 24h is closed, 24h-1ms open, invalid timestamps prove nothing', () => {
  const base = { transportKind: 'meta-cloud' as const, nowMs: now, template: 'sendable' as const };
  expect(planWhatsAppReminderRoute({ ...base, lastInboundAtMs: now - DAY + 1 })).toEqual({ route: 'text' });
  expect(planWhatsAppReminderRoute({ ...base, lastInboundAtMs: now - DAY })).toEqual({ route: 'template' });
  expect(planWhatsAppReminderRoute({ ...base, lastInboundAtMs: 0 })).toEqual({ route: 'template' });
  expect(planWhatsAppReminderRoute({ ...base, lastInboundAtMs: now + mins })).toEqual({ route: 'template' });
  expect(planWhatsAppReminderRoute({ ...base, lastInboundAtMs: Number.NaN })).toEqual({ route: 'template' });
});

test('window planner: baileys always text; meta closed window holds with named reasons', () => {
  expect(planWhatsAppReminderRoute({
    transportKind: 'baileys', lastInboundAtMs: 0, nowMs: now, template: 'unconfigured',
  })).toEqual({ route: 'text' });
  expect(planWhatsAppReminderRoute({
    transportKind: 'meta-cloud', lastInboundAtMs: 0, nowMs: now, template: 'unconfigured',
  })).toEqual({ route: 'hold', reason: 'template_not_configured' });
  expect(planWhatsAppReminderRoute({
    transportKind: 'meta-cloud', lastInboundAtMs: 0, nowMs: now, template: 'unapproved',
  })).toEqual({ route: 'hold', reason: 'template_unapproved' });
  expect(planWhatsAppReminderRoute({
    transportKind: 'meta-cloud', lastInboundAtMs: 0, nowMs: now, template: 'variable_missing',
  })).toEqual({ route: 'hold', reason: 'template_variable_missing' });
});

// --- config parse + save validation --------------------------------------------

test('transports parse: whatsapp template + test number round-trip, malformed refuses whole', () => {
  const ok = parseReminderTransports({
    smtp: null, smsWebhook: null, optout: null,
    whatsappTemplate: { name: 'appt_reminder', languageCode: 'en_US', bindings: ['name', 'start'] },
    whatsappTestNumber: '+20 1999-888777',
  });
  expect(ok.ok).toBe(true);
  if (ok.ok) {
    expect(ok.value.whatsappTemplate).toEqual({ name: 'appt_reminder', languageCode: 'en_US', bindings: ['name', 'start'] });
    expect(ok.value.whatsappTestNumber).toBe(ownerNumber);
  }
  expect(parseReminderTransports({
    smtp: null, smsWebhook: null, optout: null,
    whatsappTemplate: { name: 'x', languageCode: 'en_US', bindings: ['bogus'] },
  }).ok).toBe(false);
  expect(parseReminderTransports({
    smtp: null, smsWebhook: null, optout: null, whatsappTestNumber: '123',
  }).ok).toBe(false);
  // Pre-existing stored configs without the new keys still parse (null defaults).
  const legacy = parseReminderTransports({ smtp: null, smsWebhook: null, optout: null });
  expect(legacy.ok && legacy.value.whatsappTemplate === null && legacy.value.whatsappTestNumber === null).toBe(true);
});

test('save validation: registry refusals name the reason; approved body-only template saves', () => {
  const cfg = { name: 'appt_reminder', languageCode: 'en_US', bindings: ['name', 'service', 'start'] as Array<'name' | 'service' | 'start'> };
  expect(validateReminderTemplateConfig(cfg, approvedEntry)).toEqual({ ok: true });
  expect(validateReminderTemplateConfig(cfg, undefined).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'pending', bodyVariableCount: 3 }).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'approved', bodyVariableCount: 2 }).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'approved', bodyVariableCount: 3, headerVariableCount: 1 }).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'approved', bodyVariableCount: 3, headerFormat: 'IMAGE' }).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'approved', bodyVariableCount: 3, urlButtonVariable: true }).ok).toBe(false);
  expect(validateReminderTemplateConfig(cfg, { status: 'approved', missing: true, bodyVariableCount: 3 }).ok).toBe(false);
});

test('configure transports: unapproved template refused with reason and nothing stored', () => {
  const h = harness({ registry: new Map([['appt_reminder:en_US', { status: 'pending', bodyVariableCount: 3 }]]) });
  const result = h.configureTemplate();
  expect(result.ok).toBe(false);
  expect(result.reason).toContain('pending');
  expect(h.agenda.reminderTransports().whatsappTemplate).toBeNull();
  h.registry.set('appt_reminder:en_US', approvedEntry);
  expect(h.configureTemplate().ok).toBe(true);
  expect(h.agenda.reminderTransports().whatsappTemplate?.name).toBe('appt_reminder');
});

// --- dispatch -------------------------------------------------------------------

test('out-of-window meta reminder sends via approved template with rendered bindings', async () => {
  const h = harness();
  expect(h.configureTemplate().ok).toBe(true);
  await h.book();
  await h.agenda.tick();
  const row = must(h.whatsappRow());
  expect(row.state).toBe('sent');
  expect(row.sendRoute).toBe('template');
  expect(h.textCalls.length).toBe(0);
  expect(h.templateCalls.length).toBe(1);
  expect(h.templateCalls[0]?.params[0]).toBe('Mona');
  expect(h.templateCalls[0]?.params[1]).toBe('consult');
  const intent = must(h.ledger.getIntent(must(row.sendIntentId)));
  expect(intent.actionKind).toBe('template');
});

test('in-window meta and baileys reminders keep the text path unchanged', async () => {
  const inWindow = harness({ lastInboundAtMs: now - 60 * mins });
  expect(inWindow.configureTemplate().ok).toBe(true);
  await inWindow.book();
  await inWindow.agenda.tick();
  expect(must(inWindow.whatsappRow()).sendRoute).toBe('text');
  expect(inWindow.textCalls.length).toBe(1);
  expect(inWindow.templateCalls.length).toBe(0);

  const baileys = harness({ transportKind: 'baileys', lastInboundAtMs: 0 });
  await baileys.book();
  await baileys.agenda.tick();
  expect(must(baileys.whatsappRow()).state).toBe('sent');
  expect(baileys.textCalls.length).toBe(1);
});

test('out-of-window without a template holds named, burns no attempt, sends once configured', async () => {
  const h = harness();
  await h.book();
  await h.agenda.tick();
  let row = must(h.whatsappRow());
  expect(row.state).toBe('held');
  expect(row.lastError).toBe('template_not_configured');
  expect(row.attempts).toBe(0);
  expect(h.textCalls.length + h.templateCalls.length).toBe(0);
  expect(h.configureTemplate().ok).toBe(true);
  h.setNow(now + 137 * mins);
  await h.agenda.tick();
  row = must(h.whatsappRow());
  expect(row.state).toBe('sent');
  expect(row.sendRoute).toBe('template');
});

test('template approved at save but paused at dispatch holds unapproved, then sends when re-approved', async () => {
  const h = harness();
  expect(h.configureTemplate().ok).toBe(true);
  h.registry.set('appt_reminder:en_US', { status: 'paused', bodyVariableCount: 3 });
  await h.book();
  await h.agenda.tick();
  let row = must(h.whatsappRow());
  expect(row.state).toBe('held');
  expect(row.lastError).toBe('template_unapproved');
  expect(row.attempts).toBe(0);
  h.registry.set('appt_reminder:en_US', approvedEntry);
  h.setNow(now + 137 * mins);
  await h.agenda.tick();
  row = must(h.whatsappRow());
  expect(row.state).toBe('sent');
});

test('dispatch-time policy refusal holds dispatch_blocked without dying; window reopening sends text', async () => {
  const h = harness({ templateOutcomes: ['policy_denied', 'policy_denied', 'policy_denied', 'policy_denied', 'policy_denied'] });
  expect(h.configureTemplate().ok).toBe(true);
  await h.book();
  for (let i = 0; i < 5; i++) {
    await h.agenda.tick();
    h.setNow(now + 121 * mins + (i + 1) * 16 * mins);
  }
  let row = must(h.whatsappRow());
  expect(row.state).toBe('held');
  expect(row.lastError).toBe('dispatch_blocked');
  // Customer writes back: the window reopens and the text path takes over.
  const reopened = harness({ lastInboundAtMs: now - mins });
  expect(reopened.configureTemplate().ok).toBe(true);
  await reopened.book();
  await reopened.agenda.tick();
  row = must(reopened.whatsappRow());
  expect(row.state).toBe('sent');
  expect(row.sendRoute).toBe('text');
});

test('missing binding value holds template_variable_missing instead of sending a blank', async () => {
  const h = harness();
  const saved = h.agenda.configureReminderTransportsDetailed({
    smtp: null, smsWebhook: null, optout: null,
    whatsappTemplate: { name: 'appt_reminder', languageCode: 'en_US', bindings: ['name', 'service', 'link'] },
    whatsappTestNumber: ownerNumber,
  });
  expect(saved.ok).toBe(true);
  await h.book();
  await h.agenda.tick();
  const row = must(h.whatsappRow());
  expect(row.state).toBe('held');
  expect(row.lastError).toBe('template_variable_missing');
  expect(h.templateCalls.length).toBe(0);
});

// --- test-send ------------------------------------------------------------------

test('whatsapp test-send reaches only the owner number through the unified ledger', async () => {
  const h = harness();
  expect(h.configureTemplate().ok).toBe(true);
  const result = await h.agenda.testReminder('whatsapp', ownerNumber);
  expect(result.sent).toBe(true);
  expect(result.code).toBe('sent');
  expect(h.textCalls).toEqual([{ chatId: ownerChat, text: expect.stringContaining('test') }]);
  const testRow = h.agenda.listReminderDeliveries().find(d => d.kind === 'test');
  expect(must(testRow).state).toBe('sent');
  expect(must(testRow).contactId).toBe(ownerChat);
  const intent = must(h.ledger.getIntent(must(must(testRow).sendIntentId)));
  expect(intent.transactional).toBe(true);
  // Same deterministic bucket: a double-click replays, never double-sends.
  const again = await h.agenda.testReminder('whatsapp', ownerNumber);
  expect(again.sent).toBe(true);
  expect(h.textCalls.length).toBe(1);
});

test('whatsapp test-send refuses customers and unconfigured owner numbers', async () => {
  const h = harness();
  expect(h.configureTemplate().ok).toBe(true);
  const toCustomer = await h.agenda.testReminder('whatsapp', '201111222333');
  expect(toCustomer.sent).toBe(false);
  expect(toCustomer.code).toBe('test_send_owner_only');
  expect(h.textCalls.length).toBe(0);

  const unconfigured = harness();
  const noNumber = await unconfigured.agenda.testReminder('whatsapp', ownerNumber);
  expect(noNumber.sent).toBe(false);
  expect(noNumber.code).toBe('test_number_unconfigured');
  expect(unconfigured.textCalls.length).toBe(0);
});

test('whatsapp test-send is rate-limited', async () => {
  const h = harness();
  expect(h.configureTemplate().ok).toBe(true);
  for (let i = 0; i < 5; i++) {
    h.setNow(now + i * 6 * mins); // distinct deterministic buckets
    expect((await h.agenda.testReminder('whatsapp', ownerNumber)).sent).toBe(true);
  }
  h.setNow(now + 31 * mins);
  const limited = await h.agenda.testReminder('whatsapp', ownerNumber);
  expect(limited.sent).toBe(false);
  expect(limited.code).toBe('rate_limited');
  expect(h.textCalls.length).toBe(5);
});

// --- migration --------------------------------------------------------------------

test('migration v4: reminder rows default kind=reminder and null route until attempted', async () => {
  const h = harness({ transportKind: 'baileys' });
  await h.book();
  await h.agenda.tick();
  const row = must(h.whatsappRow());
  expect(row.kind).toBe('reminder');
  expect(row.sendRoute).toBe('text');
  // Test rows never enter the reminder dispatch path.
  expect(h.configureTemplate().ok).toBe(true);
  await h.agenda.testReminder('whatsapp', ownerNumber);
  const before = h.textCalls.length;
  await h.agenda.tick();
  expect(h.textCalls.length).toBe(before);
});
