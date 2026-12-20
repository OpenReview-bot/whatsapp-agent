import type { Database } from 'bun:sqlite';
import { isMetaTemplateName } from '../domain/meta-template-name';
import {
  templateSendBlockReason,
  type MetaTemplateRecord, type MetaTemplateSyncState,
} from '../domain/meta-template-lifecycle';
import type { SendIntent } from '../domain/send-ledger';
import type { VerifiedTemplateAuthorization } from '../domain/send-intent-service';
import { isRecord, readChoice, readSqliteNumber, readSqliteRow, readSqliteText } from '../domain/sqlite-values';
import { runMigrations } from '../persistence/sqlite/migrations';

/**
 * #461 remainder: Meta template fallback for out-of-window agenda messages.
 *
 * Waitlist promotion offers and booking reminders are time-critical: a
 * promotion hold lives ten minutes, a reminder is worthless after the slot
 * starts. On the Meta Cloud transport a free-form text outside the 24-hour
 * customer-service window is refused by the transport, so an offer queued
 * for a visitor who last wrote days ago used to burn its bounded retries
 * and die. This module is the honest alternative: outside the window the
 * message rides an owner-configured approved template, and when no usable
 * template exists the delivery holds with a named reason the owner can see
 * and fix — never a silent drop, never a free-form send Meta will refuse.
 *
 * The Baileys transport has no service window; its path is unchanged.
 */

/** Meta's customer-service window; parity with the transport's rejection. */
export const AGENDA_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type AgendaTransport = 'meta-cloud' | 'baileys';
export type AgendaMessageKind = 'offer' | 'reminder';

/**
 * Whether a free-form message may ride the Meta service window right now.
 * Parity with MetaCloudApi.sendText: a timestamp that is missing, invalid,
 * or in the future proves nothing, and exactly 24h after the last inbound
 * the window is already closed (`now - last >= window` refuses).
 */
export function agendaWithinServiceWindow(lastInboundAtMs: number, nowMs: number): boolean {
  return Number.isSafeInteger(lastInboundAtMs) && lastInboundAtMs > 0 && lastInboundAtMs <= nowMs &&
    nowMs - lastInboundAtMs < AGENDA_SERVICE_WINDOW_MS;
}

/** The fixed agenda vocabulary a template variable may bind to. */
export const AGENDA_TEMPLATE_VARIABLES = [
  'name', 'service', 'provider', 'start', 'link', 'minutes_left',
] as const;
export type AgendaTemplateVariable = typeof AGENDA_TEMPLATE_VARIABLES[number];

export interface AgendaTemplateConfig {
  name: string;
  language: string;
  /** Positional bindings for {{1}}..{{n}}, in order. */
  variables: AgendaTemplateVariable[];
}

export interface AgendaMessageSettings {
  offerTemplate: AgendaTemplateConfig | null;
  reminderTemplate: AgendaTemplateConfig | null;
  remindersEnabled: boolean;
  reminderLeadMinutes: number;
}

export const DEFAULT_AGENDA_MESSAGE_SETTINGS: AgendaMessageSettings = {
  offerTemplate: null,
  reminderTemplate: null,
  remindersEnabled: true,
  reminderLeadMinutes: 24 * 60,
};

const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const MAX_TEMPLATE_VARIABLES = 16;

export interface AgendaTemplateRegistryLookup {
  record?: MetaTemplateRecord;
  syncState?: MetaTemplateSyncState;
}
export type AgendaTemplateRegistry = (name: string, language: string) => AgendaTemplateRegistryLookup;

function parseTemplateConfig(value: unknown): AgendaTemplateConfig | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (!keys.every(key => ['name', 'language', 'variables'].includes(key))) return null;
  const { name, language, variables } = value;
  if (typeof name !== 'string' || !isMetaTemplateName(name)) return null;
  if (typeof language !== 'string' || !TEMPLATE_LANGUAGE.test(language)) return null;
  if (!Array.isArray(variables) || variables.length > MAX_TEMPLATE_VARIABLES) return null;
  const parsed: AgendaTemplateVariable[] = [];
  for (const variable of variables) {
    const match = AGENDA_TEMPLATE_VARIABLES.find(candidate => candidate === variable);
    if (!match) return null;
    parsed.push(match);
  }
  return { name, language, variables: parsed };
}

/** Shape-validates settings input; returns null on any malformed field. */
export function parseAgendaMessageSettings(value: unknown): AgendaMessageSettings | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (!keys.every(key => ['offerTemplate', 'reminderTemplate', 'remindersEnabled', 'reminderLeadMinutes'].includes(key))) {
    return null;
  }
  const offerTemplate = value.offerTemplate === null || value.offerTemplate === undefined
    ? null : parseTemplateConfig(value.offerTemplate);
  if (value.offerTemplate !== null && value.offerTemplate !== undefined && !offerTemplate) return null;
  const reminderTemplate = value.reminderTemplate === null || value.reminderTemplate === undefined
    ? null : parseTemplateConfig(value.reminderTemplate);
  if (value.reminderTemplate !== null && value.reminderTemplate !== undefined && !reminderTemplate) return null;
  const remindersEnabled = value.remindersEnabled === undefined ? true : value.remindersEnabled;
  if (typeof remindersEnabled !== 'boolean') return null;
  const reminderLeadMinutes = value.reminderLeadMinutes === undefined
    ? DEFAULT_AGENDA_MESSAGE_SETTINGS.reminderLeadMinutes : value.reminderLeadMinutes;
  if (typeof reminderLeadMinutes !== 'number' || !Number.isSafeInteger(reminderLeadMinutes) ||
      reminderLeadMinutes < 15 || reminderLeadMinutes > 7 * 24 * 60) return null;
  return { offerTemplate, reminderTemplate, remindersEnabled, reminderLeadMinutes };
}

/**
 * Save-time validation against the synced template registry (#417/#570
 * lifecycle). Fail-closed: once a sync has run, a template that is missing,
 * unapproved, paused, or deleted cannot be saved; the binding count must
 * match the synced body, and templates needing header media or a header
 * variable are refused (agenda templates are body-only). Before any sync
 * has ever run there is nothing to check against — the name stands, and
 * the send-time verifier re-checks the lifecycle before every dispatch.
 */
export function validateAgendaTemplateConfig(
  config: AgendaTemplateConfig,
  registry: AgendaTemplateRegistry | undefined,
): string[] {
  if (!registry) return [];
  const { record, syncState } = registry(config.name, config.language);
  const blockReason = templateSendBlockReason(record, syncState, config.name);
  if (blockReason) return [blockReason];
  if (!record) return [];
  const errors: string[] = [];
  if (record.bodyVariableCount !== undefined && record.bodyVariableCount !== config.variables.length) {
    errors.push(
      `Meta template "${config.name}" body requires ${record.bodyVariableCount} variable(s); ` +
      `bind exactly that many agenda variables`);
  }
  if (record.headerFormat && record.headerFormat !== 'TEXT') {
    errors.push(
      `Meta template "${config.name}" has a ${record.headerFormat} header; ` +
      'agenda messages cannot supply header media — choose a text-only template');
  } else if ((record.headerVariableCount ?? 0) > 0) {
    errors.push(
      `Meta template "${config.name}" header requires a {{1}} variable; ` +
      'agenda messages bind body variables only — choose a template without a header variable');
  }
  if (record.buttons?.some(button => button.urlHasVariable)) {
    errors.push(
      `Meta template "${config.name}" has a URL button with a {{1}} suffix; ` +
      'agenda messages cannot fill button parameters — put the link in the body instead');
  }
  return errors;
}

export function validateAgendaMessageSettings(
  settings: AgendaMessageSettings,
  registry: AgendaTemplateRegistry | undefined,
): string[] {
  return [
    ...(settings.offerTemplate ? validateAgendaTemplateConfig(settings.offerTemplate, registry) : []),
    ...(settings.reminderTemplate ? validateAgendaTemplateConfig(settings.reminderTemplate, registry) : []),
  ];
}

/** Values an agenda message can offer its template variables. */
export interface AgendaTemplateValues {
  name?: string;
  service?: string;
  provider?: string;
  start?: string;
  link?: string;
  minutes_left?: string;
}

/**
 * Resolves positional parameters; a missing or empty value names its
 * variable so the delivery can hold honestly instead of sending a
 * malformed template Meta would refuse.
 */
export function resolveAgendaTemplateParameters(
  config: AgendaTemplateConfig,
  values: AgendaTemplateValues,
): { parameters: string[] } | { missing: AgendaTemplateVariable } {
  const parameters: string[] = [];
  for (const variable of config.variables) {
    const value = values[variable];
    if (typeof value !== 'string' || !value.trim()) return { missing: variable };
    parameters.push(value.trim().slice(0, 1024));
  }
  return { parameters };
}

export type AgendaDeliveryPlan =
  | { route: 'text' }
  | { route: 'template'; config: AgendaTemplateConfig; parameters: string[] }
  | { route: 'held'; holdReason: string };

/**
 * The routing decision for one agenda message. Baileys and in-window Meta
 * send free-form text exactly as before; out-of-window Meta sends the
 * configured template for the message kind, or holds with a named reason.
 */
export function planAgendaDelivery(input: {
  transport: AgendaTransport;
  lastInboundAtMs: number;
  nowMs: number;
  kind: AgendaMessageKind;
  settings: AgendaMessageSettings;
  values: AgendaTemplateValues;
}): AgendaDeliveryPlan {
  if (input.transport === 'baileys' || agendaWithinServiceWindow(input.lastInboundAtMs, input.nowMs)) {
    return { route: 'text' };
  }
  const config = input.kind === 'offer' ? input.settings.offerTemplate : input.settings.reminderTemplate;
  if (!config) {
    return {
      route: 'held',
      holdReason: input.kind === 'offer'
        ? 'template_not_configured: the 24-hour window is closed and no offer template is configured'
        : 'template_not_configured: the 24-hour window is closed and no reminder template is configured',
    };
  }
  const resolved = resolveAgendaTemplateParameters(config, input.values);
  if ('missing' in resolved) {
    return {
      route: 'held',
      holdReason: `template_variable_missing: {{${config.variables.indexOf(resolved.missing) + 1}}} (${resolved.missing}) has no value for this message`,
    };
  }
  return { route: 'template', config, parameters: resolved.parameters };
}

/** One planned agenda message handed to the runtime for ledger delivery. */
export interface AgendaOutboundMessage {
  kind: AgendaMessageKind;
  chatId: string;
  text: string;
  route: 'text' | 'template';
  /** Deterministic SendLedger source id (FL-067): retries never double-send. */
  sourceId: string;
  expiresAtMs: number;
  template?: { name: string; languageCode: string; parameters: string[] };
  /** Consent evidence the template verifier re-checks at dispatch. */
  consentRef: string;
  optedInAtMs: number;
  /** Path the runtime absolutizes when a public base URL is configured. */
  linkPath?: string;
}

export type AgendaDeliveryOutcome =
  | { state: 'sent' }
  | { state: 'failed' }
  | { state: 'held'; holdReason: string };

export type AgendaOutboundState = 'pending' | 'sent' | 'held' | 'failed' | 'lapsed' | 'superseded';

export interface AgendaOutboundRow {
  id: string;
  kind: AgendaMessageKind;
  appointmentId: string;
  entryId: string | null;
  chatId: string;
  dueMs: number;
  expiresMs: number;
  state: AgendaOutboundState;
  attempts: number;
  route: string | null;
  holdReason: string | null;
  consentRef: string;
  optedInAtMs: number;
}

export const MAX_AGENDA_DELIVERY_ATTEMPTS = 3;

interface OutboundRow {
  id: string; kind: string; appointment_id: string; entry_id: string | null;
  chat_id: string; due_ms: number; expires_ms: number; state: string;
  attempts: number; route: string | null; hold_reason: string | null;
  consent_ref: string; opted_in_ms: number;
}

function readOutbound(row: OutboundRow): AgendaOutboundRow {
  const read = readSqliteRow(row);
  return {
    id: readSqliteText(read, 'id'),
    kind: readSqliteText(read, 'kind') === 'offer' ? 'offer' : 'reminder',
    appointmentId: readSqliteText(read, 'appointment_id'),
    entryId: typeof row.entry_id === 'string' ? row.entry_id : null,
    chatId: readSqliteText(read, 'chat_id'),
    dueMs: readSqliteNumber(read, 'due_ms'),
    expiresMs: readSqliteNumber(read, 'expires_ms'),
    state: readChoice(readSqliteText(read, 'state'),
      ['pending', 'sent', 'held', 'failed', 'lapsed', 'superseded'] as const, 'agenda outbound state'),
    attempts: readSqliteNumber(read, 'attempts'),
    route: typeof row.route === 'string' ? row.route : null,
    holdReason: typeof row.hold_reason === 'string' ? row.hold_reason : null,
    consentRef: readSqliteText(read, 'consent_ref'),
    optedInAtMs: readSqliteNumber(read, 'opted_in_ms'),
  };
}

/**
 * Durable agenda message state (#461): owner message settings plus the
 * outbound queue for booking reminders and internal waitlist offers.
 * Public waitlist offers keep their own delivery table in public-booking
 * (claim-link bookkeeping); both share the plan/outcome vocabulary here.
 * A held row is re-planned on every tick — the window may reopen or the
 * template may be approved — and holding never burns a delivery attempt.
 */
export class AgendaMessageStore {
  constructor(private readonly db: Database, private readonly brandId: string) {
    runMigrations(db, 'agenda.message_delivery', [{
      version: 1, name: 'settings_and_outbound', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_message_settings (
          brand_id TEXT NOT NULL PRIMARY KEY, config TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agenda_outbound (
          brand_id TEXT NOT NULL, id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('offer','reminder')),
          appointment_id TEXT NOT NULL, entry_id TEXT,
          chat_id TEXT NOT NULL,
          due_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending'
            CHECK(state IN ('pending','sent','held','failed','lapsed','superseded')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
          route TEXT, hold_reason TEXT,
          consent_ref TEXT NOT NULL, opted_in_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_agenda_outbound_due
          ON agenda_outbound(brand_id, state, due_ms);
        CREATE INDEX IF NOT EXISTS idx_agenda_outbound_appointment
          ON agenda_outbound(brand_id, appointment_id);
        CREATE INDEX IF NOT EXISTS idx_agenda_outbound_chat
          ON agenda_outbound(brand_id, chat_id);
      `),
    }]);
  }

  settings(): AgendaMessageSettings {
    const row = this.db.query<{ config: string }, [string]>(
      'SELECT config FROM agenda_message_settings WHERE brand_id=?').get(this.brandId);
    if (!row) return { ...DEFAULT_AGENDA_MESSAGE_SETTINGS };
    try {
      return parseAgendaMessageSettings(JSON.parse(row.config)) ?? { ...DEFAULT_AGENDA_MESSAGE_SETTINGS };
    } catch {
      return { ...DEFAULT_AGENDA_MESSAGE_SETTINGS };
    }
  }

  saveSettings(settings: AgendaMessageSettings): void {
    this.db.run(`
      INSERT INTO agenda_message_settings (brand_id, config) VALUES (?,?)
      ON CONFLICT(brand_id) DO UPDATE SET config=excluded.config
    `, [this.brandId, JSON.stringify(settings)]);
  }

  /** Idempotent schedule: one live row per (kind, appointment, entry). */
  schedule(row: Omit<AgendaOutboundRow, 'state' | 'attempts' | 'route' | 'holdReason'>, nowMs: number): AgendaOutboundRow {
    this.db.run(`
      INSERT INTO agenda_outbound
        (brand_id,id,kind,appointment_id,entry_id,chat_id,due_ms,expires_ms,state,attempts,route,hold_reason,consent_ref,opted_in_ms,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,'pending',0,NULL,NULL,?,?,?,?)
      ON CONFLICT(brand_id,id) DO NOTHING
    `, [this.brandId, row.id, row.kind, row.appointmentId, row.entryId, row.chatId,
      row.dueMs, row.expiresMs, row.consentRef, row.optedInAtMs, nowMs, nowMs]);
    const saved = this.get(row.id);
    if (!saved) throw new Error('Agenda outbound row was not saved');
    return saved;
  }

  /** Re-times a live row (settings lead changed); sent/terminal rows stand. */
  retime(id: string, dueMs: number, nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET due_ms=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending','held')
    `, [dueMs, nowMs, this.brandId, id]);
  }

  get(id: string): AgendaOutboundRow | undefined {
    const row = this.db.query<OutboundRow, [string, string]>(
      'SELECT * FROM agenda_outbound WHERE brand_id=? AND id=?').get(this.brandId, id);
    return row ? readOutbound(row) : undefined;
  }

  /** Rows owed a (re)plan now: pending/held, due, unexpired, attempts left. */
  due(nowMs: number, limit = 20): AgendaOutboundRow[] {
    return this.db.query<OutboundRow, [string, number, number, number, number]>(`
      SELECT * FROM agenda_outbound
      WHERE brand_id=? AND state IN ('pending','held') AND due_ms<=? AND expires_ms>?
        AND attempts<?
      ORDER BY due_ms ASC LIMIT ?
    `).all(this.brandId, nowMs, nowMs, MAX_AGENDA_DELIVERY_ATTEMPTS, limit).map(readOutbound);
  }

  /** Rows whose moment passed unsent: offers lapsed, reminders overtaken. */
  expireDue(nowMs: number): number {
    const result = this.db.run(`
      UPDATE agenda_outbound SET state='lapsed', updated_at_ms=?
      WHERE brand_id=? AND state IN ('pending','held') AND expires_ms<=?
    `, [nowMs, this.brandId, nowMs]);
    return result.changes;
  }

  markSent(id: string, route: 'text' | 'template', nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET state='sent', route=?, hold_reason=NULL, attempts=attempts+1, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending','held')
    `, [route, nowMs, this.brandId, id]);
  }

  /** A transport failure burns one bounded attempt; holds never do. */
  markFailed(id: string, route: 'text' | 'template', nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET attempts=attempts+1, route=?,
        state=CASE WHEN attempts+1>=? THEN 'failed' ELSE 'pending' END, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending','held')
    `, [route, MAX_AGENDA_DELIVERY_ATTEMPTS, nowMs, this.brandId, id]);
  }

  markHeld(id: string, holdReason: string, nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET state='held', hold_reason=?, updated_at_ms=?
      WHERE brand_id=? AND id=? AND state IN ('pending','held')
    `, [holdReason.slice(0, 512), nowMs, this.brandId, id]);
  }

  /** Cancel/reschedule/outcome: nothing pending may outlive its booking. */
  supersedeForAppointment(appointmentId: string, nowMs: number, exceptId?: string): void {
    this.db.run(`
      UPDATE agenda_outbound SET state='superseded', updated_at_ms=?
      WHERE brand_id=? AND appointment_id=? AND state IN ('pending','held') AND id<>?
    `, [nowMs, this.brandId, appointmentId, exceptId ?? '']);
  }

  /** Consent revoked (#461): nothing pending may send to that chat. */
  supersedeForChat(chatId: string, nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET state='superseded', updated_at_ms=?
      WHERE brand_id=? AND chat_id=? AND state IN ('pending','held')
    `, [nowMs, this.brandId, chatId]);
  }

  supersedeForEntry(entryId: string, nowMs: number): void {
    this.db.run(`
      UPDATE agenda_outbound SET state='superseded', updated_at_ms=?
      WHERE brand_id=? AND entry_id=? AND state IN ('pending','held')
    `, [nowMs, this.brandId, entryId]);
  }

  forAppointment(appointmentId: string): AgendaOutboundRow[] {
    return this.db.query<OutboundRow, [string, string]>(
      'SELECT * FROM agenda_outbound WHERE brand_id=? AND appointment_id=? ORDER BY created_at_ms ASC'
    ).all(this.brandId, appointmentId).map(readOutbound);
  }

  forEntry(entryId: string): AgendaOutboundRow | undefined {
    const row = this.db.query<OutboundRow, [string, string]>(
      'SELECT * FROM agenda_outbound WHERE brand_id=? AND entry_id=? ORDER BY created_at_ms DESC LIMIT 1'
    ).get(this.brandId, entryId);
    return row ? readOutbound(row) : undefined;
  }

  counts(): { remindersPending: number; remindersHeld: number; offersHeld: number; failed: number } {
    const rows = this.db.query<{ kind: string; state: string; n: number }, [string]>(
      'SELECT kind, state, COUNT(*) AS n FROM agenda_outbound WHERE brand_id=? GROUP BY kind, state'
    ).all(this.brandId);
    const count = (kind: string, state: string) =>
      rows.find(row => row.kind === kind && row.state === state)?.n ?? 0;
    return {
      remindersPending: count('reminder', 'pending'),
      remindersHeld: count('reminder', 'held'),
      offersHeld: count('offer', 'held'),
      failed: count('reminder', 'failed') + count('offer', 'failed'),
    };
  }

  /** Erasure support (#249): outbound rows are contact rows by chat id. */
  eraseForChat(chatId: string): number {
    const result = this.db.run(
      'DELETE FROM agenda_outbound WHERE brand_id=? AND chat_id=?', [this.brandId, chatId]);
    return result.changes;
  }
}

export const AGENDA_TEMPLATE_WORKFLOW_ID = 'agenda-booking';

export interface AgendaTemplateEvidence {
  consentRef: string;
  optedInAtMs: number;
  /** The offer/reminder is still live at dispatch time. */
  relevant: boolean;
  /** Business timezone for the quiet-hours record (agenda sends are transactional). */
  timeZone: string;
}

export interface AgendaTemplateLookups {
  settings: () => AgendaMessageSettings;
  registry: AgendaTemplateRegistry;
  /** Fresh consent + relevance evidence for one agenda intent, or null. */
  evidence: (intent: SendIntent, nowMs: number) => AgendaTemplateEvidence | null;
}

/**
 * Dispatch-time authorization for agenda template intents, mirroring the
 * proactive (A08) verifier's discipline: the intent's own claims prove
 * nothing. The configured template must still be the one named, the synced
 * lifecycle must still call it sendable, the consent evidence must match
 * the agenda record exactly, and the offer/reminder must still be live.
 * Anything else throws, the intent fails closed, and the agenda delivery
 * holds with the reason instead of sending.
 */
export function verifyAgendaTemplateAuthorization(
  intent: SendIntent,
  nowMs: number,
  lookups: AgendaTemplateLookups,
): VerifiedTemplateAuthorization {
  if (intent.sourceKind !== 'autopilot' || intent.actionKind !== 'template' ||
      !intent.template || !intent.templateEligibility ||
      intent.templateEligibility.sourceWorkflowId !== AGENDA_TEMPLATE_WORKFLOW_ID) {
    throw new Error('Agenda template authorization is unavailable');
  }
  const kind: AgendaMessageKind | null = intent.sourceId.startsWith('agenda-offer:') ? 'offer'
    : intent.sourceId.startsWith('agenda-reminder:') ? 'reminder' : null;
  if (!kind) throw new Error('Agenda template authorization is unavailable');
  const settings = lookups.settings();
  const config = kind === 'offer' ? settings.offerTemplate : settings.reminderTemplate;
  if (!config || config.name !== intent.template.name || config.language !== intent.template.languageCode) {
    throw new Error('Agenda template configuration changed since the intent was created');
  }
  const { record, syncState } = lookups.registry(config.name, config.language);
  const blockReason = templateSendBlockReason(record, syncState, config.name);
  if (blockReason) throw new Error(blockReason);
  if (!record) {
    // Agenda templates are new surface: without a synced approval record
    // there is no evidence Meta approved this template, so fail closed
    // where the legacy broadcast path would trust the operator's name.
    throw new Error(
      `Meta template "${config.name}" has no synced approval record; sync templates before agenda sends`);
  }
  const evidence = lookups.evidence(intent, nowMs);
  if (!evidence || !evidence.relevant ||
      evidence.consentRef !== intent.templateEligibility.consentRef ||
      evidence.optedInAtMs !== intent.templateEligibility.optedInAtMs) {
    throw new Error('Agenda consent or relevance evidence changed');
  }
  return {
    consentRef: evidence.consentRef,
    optedInAtMs: evidence.optedInAtMs,
    approvedTemplate: { name: config.name, languageCode: config.language },
    sourceWorkflowId: AGENDA_TEMPLATE_WORKFLOW_ID,
    relevant: true,
    relevanceVerifiedAtMs: nowMs,
    relevanceExpiresAtMs: intent.expiresAt ?? nowMs + 5 * 60_000,
    // Offers expire in minutes and reminders precede the slot: these are
    // transactional messages the customer asked for, not marketing, so no
    // quiet-hours window blocks them (from === to blocks nothing).
    quietHours: { from: 0, to: 0, timeZone: evidence.timeZone },
  };
}
