/**
 * #418: interactive reply buttons and list messages.
 *
 * One validated shape, checked before the network call, so the composer, the API
 * routes and the sender cannot disagree about what Meta accepts. Meta rejects an
 * over-cap payload with a 400 that says nothing useful, so the caps live here and
 * the reason names the field.
 */

import { isRecord } from '../ai/response-validation';

export const INTERACTIVE_LIMITS = {
  body: 1024,
  header: 60,
  footer: 60,
  buttonTitle: 20,
  replyId: 256,
  buttons: 3,
  listButtonText: 20,
  sectionTitle: 24,
  rowTitle: 24,
  rowDescription: 72,
  totalRows: 10,
  sections: 10,
} as const;

export interface InteractiveButton {
  id: string;
  title: string;
}

export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveListSection {
  title?: string;
  rows: InteractiveListRow[];
}

export interface InteractiveButtonsPayload {
  kind: 'buttons';
  body: string;
  header?: string;
  footer?: string;
  buttons: InteractiveButton[];
}

export interface InteractiveListPayload {
  kind: 'list';
  body: string;
  header?: string;
  footer?: string;
  buttonText: string;
  sections: InteractiveListSection[];
}

export type InteractivePayload = InteractiveButtonsPayload | InteractiveListPayload;

export type InteractiveValidation =
  | { ok: true; payload: InteractivePayload }
  | { ok: false; reason: string };

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function boundedText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit) return null;
  return trimmed;
}

function validateReplyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > INTERACTIVE_LIMITS.replyId) return null;
  return trimmed;
}

function validateButtons(input: Record<string, unknown>): InteractiveValidation {
  const raw = input.buttons;
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: 'buttons must be a non-empty array' };
  if (raw.length > INTERACTIVE_LIMITS.buttons) {
    return { ok: false, reason: `a button message carries at most ${INTERACTIVE_LIMITS.buttons} buttons` };
  }
  const seen = new Set<string>();
  const buttons: InteractiveButton[] = [];
  for (const entry of raw) {
    const item = record(entry);
    if (!item) return { ok: false, reason: 'each button must be an object' };
    const id = validateReplyId(item.id);
    if (!id) return { ok: false, reason: `a button id must be 1-${INTERACTIVE_LIMITS.replyId} characters` };
    if (seen.has(id)) return { ok: false, reason: `duplicate button id: ${id}` };
    seen.add(id);
    const title = boundedText(item.title, INTERACTIVE_LIMITS.buttonTitle);
    if (!title) return { ok: false, reason: `a button title must be 1-${INTERACTIVE_LIMITS.buttonTitle} characters` };
    buttons.push({ id, title });
  }
  return { ok: true, payload: { ...basePayload(input, bodyOf(input)), kind: 'buttons', buttons } };
}

function validateList(input: Record<string, unknown>): InteractiveValidation {
  const buttonText = boundedText(input.buttonText, INTERACTIVE_LIMITS.listButtonText);
  if (!buttonText) {
    return { ok: false, reason: `the list button text must be 1-${INTERACTIVE_LIMITS.listButtonText} characters` };
  }
  const rawSections = input.sections;
  if (!Array.isArray(rawSections) || rawSections.length === 0) {
    return { ok: false, reason: 'sections must be a non-empty array' };
  }
  if (rawSections.length > INTERACTIVE_LIMITS.sections) {
    return { ok: false, reason: `a list carries at most ${INTERACTIVE_LIMITS.sections} sections` };
  }
  const seen = new Set<string>();
  const sections: InteractiveListSection[] = [];
  let totalRows = 0;
  for (const rawSection of rawSections) {
    const section = record(rawSection);
    if (!section) return { ok: false, reason: 'each section must be an object' };
    const title = section.title === undefined
      ? undefined
      : boundedText(section.title, INTERACTIVE_LIMITS.sectionTitle);
    if (section.title !== undefined && !title) {
      return { ok: false, reason: `a section title must be 1-${INTERACTIVE_LIMITS.sectionTitle} characters` };
    }
    const rawRows = section.rows;
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return { ok: false, reason: 'each section needs at least one row' };
    }
    const rows: InteractiveListRow[] = [];
    for (const rawRow of rawRows) {
      const row = record(rawRow);
      if (!row) return { ok: false, reason: 'each row must be an object' };
      const id = validateReplyId(row.id);
      if (!id) return { ok: false, reason: `a row id must be 1-${INTERACTIVE_LIMITS.replyId} characters` };
      if (seen.has(id)) return { ok: false, reason: `duplicate row id: ${id}` };
      seen.add(id);
      const rowTitle = boundedText(row.title, INTERACTIVE_LIMITS.rowTitle);
      if (!rowTitle) return { ok: false, reason: `a row title must be 1-${INTERACTIVE_LIMITS.rowTitle} characters` };
      const description = row.description === undefined
        ? undefined
        : boundedText(row.description, INTERACTIVE_LIMITS.rowDescription);
      if (row.description !== undefined && !description) {
        return { ok: false, reason: `a row description must be 1-${INTERACTIVE_LIMITS.rowDescription} characters` };
      }
      totalRows += 1;
      rows.push({ id, title: rowTitle, ...(description ? { description } : {}) });
    }
    sections.push({ ...(title ? { title } : {}), rows });
  }
  if (totalRows > INTERACTIVE_LIMITS.totalRows) {
    return { ok: false, reason: `a list carries at most ${INTERACTIVE_LIMITS.totalRows} rows` };
  }
  return {
    ok: true,
    payload: { ...basePayload(input, bodyOf(input)), kind: 'list', buttonText, sections },
  };
}

function basePayload(input: Record<string, unknown>, body: string): { body: string; header?: string; footer?: string } {
  const header = input.header === undefined ? undefined : boundedText(input.header, INTERACTIVE_LIMITS.header);
  const footer = input.footer === undefined ? undefined : boundedText(input.footer, INTERACTIVE_LIMITS.footer);
  return {
    body,
    ...(header ? { header } : {}),
    ...(footer ? { footer } : {}),
  };
}

/** The body validateInteractive already accepted. */
function bodyOf(input: Record<string, unknown>): string {
  return boundedText(input.body, INTERACTIVE_LIMITS.body) ?? '';
}

/** Validates a caller-supplied interactive payload. Never throws; the reason names the field. */
export function validateInteractive(input: unknown): InteractiveValidation {
  const candidate = record(input);
  if (!candidate) return { ok: false, reason: 'an interactive payload must be an object' };
  const body = boundedText(candidate.body, INTERACTIVE_LIMITS.body);
  if (!body) return { ok: false, reason: `the body must be 1-${INTERACTIVE_LIMITS.body} characters` };
  if (candidate.header !== undefined && !boundedText(candidate.header, INTERACTIVE_LIMITS.header)) {
    return { ok: false, reason: `the header must be 1-${INTERACTIVE_LIMITS.header} characters` };
  }
  if (candidate.footer !== undefined && !boundedText(candidate.footer, INTERACTIVE_LIMITS.footer)) {
    return { ok: false, reason: `the footer must be 1-${INTERACTIVE_LIMITS.footer} characters` };
  }
  if (candidate.kind === 'buttons') return validateButtons(candidate);
  if (candidate.kind === 'list') return validateList(candidate);
  return { ok: false, reason: "kind must be 'buttons' or 'list'" };
}

/** The Cloud API message body for a payload that already passed validation. */
export function buildInteractiveMessage(to: string, payload: InteractivePayload): Record<string, unknown> {
  const header = payload.header ? { header: { type: 'text', text: payload.header } } : {};
  const footer = payload.footer ? { footer: { text: payload.footer } } : {};
  const action = payload.kind === 'buttons'
    ? { buttons: payload.buttons.map((button) => ({ type: 'reply', reply: { id: button.id, title: button.title } })) }
    : { button: payload.buttonText, sections: payload.sections };
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      // Meta names the button message type 'button'; the list type is 'list'.
      type: payload.kind === 'buttons' ? 'button' : 'list',
      ...header,
      body: { text: payload.body },
      ...footer,
      action,
    },
  };
}
