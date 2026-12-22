/**
 * #418: one validated interactive payload shape (reply buttons / lists) shared by
 * the Meta Cloud transport, the send ledger, API/MCP surfaces, automations and the
 * moderator. Validation enforces Meta's caps before any network call and returns
 * field-level errors every surface can show verbatim.
 */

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

export type InteractivePayload =
  | { kind: 'buttons'; body: string; header?: string; footer?: string; buttons: InteractiveButton[] }
  | { kind: 'list'; body: string; header?: string; footer?: string; buttonLabel: string; sections: InteractiveListSection[] };

export interface InteractiveValidationError {
  field: string;
  message: string;
}

export type InteractiveValidationResult =
  | { ok: true; value: InteractivePayload }
  | { ok: false; errors: InteractiveValidationError[] };

/** Meta Cloud API caps for interactive messages (Graph API interactive object). */
export const INTERACTIVE_LIMITS = {
  bodyMax: 1024,
  headerMax: 60,
  footerMax: 60,
  maxButtons: 3,
  buttonIdMax: 256,
  buttonTitleMax: 20,
  listButtonLabelMax: 20,
  maxSections: 10,
  maxRowsTotal: 10,
  sectionTitleMax: 24,
  rowIdMax: 200,
  rowTitleMax: 24,
  rowDescriptionMax: 72
} as const;

/** A prompt stays actionable for one Meta customer-service window after it was sent. */
export const INTERACTIVE_PROMPT_TTL_MS = 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Meta counts characters, not UTF-16 units; Arabic text and emoji must not overcount. */
const charCount = (value: string): number => Array.from(value).length;

const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

class Validator {
  readonly errors: InteractiveValidationError[] = [];

  fail(field: string, message: string): void {
    this.errors.push({ field, message });
  }

  unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
    for (const key of Object.keys(record)) {
      if (!allowed.includes(key)) this.fail(prefix ? `${prefix}.${key}` : key, 'unknown field');
    }
  }

  text(value: unknown, field: string, max: number, required: boolean): string | undefined {
    if (value === undefined) {
      if (required) this.fail(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'string' || !value.trim()) {
      this.fail(field, required ? 'must be a non-empty string' : 'must be a non-empty string when present');
      return undefined;
    }
    const trimmed = value.trim();
    if (charCount(trimmed) > max) {
      this.fail(field, `must be at most ${max} characters`);
      return undefined;
    }
    return trimmed;
  }

  id(value: unknown, field: string, max: number): string | undefined {
    const id = this.text(value, field, max, true);
    if (id !== undefined && hasControlCharacter(id)) {
      this.fail(field, 'must not contain control characters');
      return undefined;
    }
    return id;
  }
}

function validateButtons(v: Validator, input: Record<string, unknown>, body: string | undefined, header: string | undefined, footer: string | undefined): InteractivePayload | undefined {
  v.unknownKeys(input, ['kind', 'body', 'header', 'footer', 'buttons'], '');
  const raw = input.buttons;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > INTERACTIVE_LIMITS.maxButtons) {
    v.fail('buttons', `must contain 1 to ${INTERACTIVE_LIMITS.maxButtons} reply buttons`);
    return undefined;
  }
  const buttons: InteractiveButton[] = [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  raw.forEach((entry, index) => {
    const prefix = `buttons[${index}]`;
    if (!isRecord(entry)) {
      v.fail(prefix, 'must be an object with id and title');
      return;
    }
    v.unknownKeys(entry, ['id', 'title'], prefix);
    const id = v.id(entry.id, `${prefix}.id`, INTERACTIVE_LIMITS.buttonIdMax);
    const title = v.text(entry.title, `${prefix}.title`, INTERACTIVE_LIMITS.buttonTitleMax, true);
    if (id !== undefined) {
      if (ids.has(id)) v.fail(`${prefix}.id`, `duplicate button id "${id}"`);
      ids.add(id);
    }
    if (title !== undefined) {
      // Unique titles keep the Baileys text fallback unambiguous.
      const key = title.toLowerCase();
      if (titles.has(key)) v.fail(`${prefix}.title`, `duplicate button title "${title}"`);
      titles.add(key);
    }
    if (id !== undefined && title !== undefined) buttons.push({ id, title });
  });
  if (v.errors.length > 0 || body === undefined || buttons.length !== raw.length) return undefined;
  return { kind: 'buttons', body, ...(header ? { header } : {}), ...(footer ? { footer } : {}), buttons };
}

function validateList(v: Validator, input: Record<string, unknown>, body: string | undefined, header: string | undefined, footer: string | undefined): InteractivePayload | undefined {
  v.unknownKeys(input, ['kind', 'body', 'header', 'footer', 'buttonLabel', 'sections'], '');
  const buttonLabel = v.text(input.buttonLabel, 'buttonLabel', INTERACTIVE_LIMITS.listButtonLabelMax, true);
  const rawSections = input.sections;
  if (!Array.isArray(rawSections) || rawSections.length < 1 || rawSections.length > INTERACTIVE_LIMITS.maxSections) {
    v.fail('sections', `must contain 1 to ${INTERACTIVE_LIMITS.maxSections} sections`);
    return undefined;
  }
  const sections: InteractiveListSection[] = [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  let totalRows = 0;
  rawSections.forEach((entry, sectionIndex) => {
    const prefix = `sections[${sectionIndex}]`;
    if (!isRecord(entry)) {
      v.fail(prefix, 'must be an object with rows');
      return;
    }
    v.unknownKeys(entry, ['title', 'rows'], prefix);
    // Meta requires a section title when the list has more than one section.
    const title = v.text(entry.title, `${prefix}.title`, INTERACTIVE_LIMITS.sectionTitleMax, rawSections.length > 1);
    const rawRows = entry.rows;
    if (!Array.isArray(rawRows) || rawRows.length < 1) {
      v.fail(`${prefix}.rows`, 'must contain at least 1 row');
      return;
    }
    totalRows += rawRows.length;
    const rows: InteractiveListRow[] = [];
    rawRows.forEach((rowEntry, rowIndex) => {
      const rowPrefix = `${prefix}.rows[${rowIndex}]`;
      if (!isRecord(rowEntry)) {
        v.fail(rowPrefix, 'must be an object with id and title');
        return;
      }
      v.unknownKeys(rowEntry, ['id', 'title', 'description'], rowPrefix);
      const id = v.id(rowEntry.id, `${rowPrefix}.id`, INTERACTIVE_LIMITS.rowIdMax);
      const rowTitle = v.text(rowEntry.title, `${rowPrefix}.title`, INTERACTIVE_LIMITS.rowTitleMax, true);
      const description = v.text(rowEntry.description, `${rowPrefix}.description`, INTERACTIVE_LIMITS.rowDescriptionMax, false);
      if (id !== undefined) {
        if (ids.has(id)) v.fail(`${rowPrefix}.id`, `duplicate row id "${id}"`);
        ids.add(id);
      }
      if (rowTitle !== undefined) {
        const key = rowTitle.toLowerCase();
        if (titles.has(key)) v.fail(`${rowPrefix}.title`, `duplicate row title "${rowTitle}"`);
        titles.add(key);
      }
      if (id !== undefined && rowTitle !== undefined) {
        rows.push({ id, title: rowTitle, ...(description ? { description } : {}) });
      }
    });
    if (rows.length === rawRows.length) sections.push({ ...(title ? { title } : {}), rows });
  });
  if (totalRows > INTERACTIVE_LIMITS.maxRowsTotal) {
    v.fail('sections', `must contain at most ${INTERACTIVE_LIMITS.maxRowsTotal} rows in total`);
  }
  if (v.errors.length > 0 || body === undefined || buttonLabel === undefined || sections.length !== rawSections.length) return undefined;
  return { kind: 'list', body, ...(header ? { header } : {}), ...(footer ? { footer } : {}), buttonLabel, sections };
}

/** Validates and normalizes (trims) an interactive payload from any surface. */
export function validateInteractivePayload(input: unknown): InteractiveValidationResult {
  const v = new Validator();
  if (!isRecord(input)) {
    return { ok: false, errors: [{ field: 'payload', message: 'must be an object with kind "buttons" or "list"' }] };
  }
  if (input.kind !== 'buttons' && input.kind !== 'list') {
    return { ok: false, errors: [{ field: 'kind', message: 'must be "buttons" or "list"' }] };
  }
  const body = v.text(input.body, 'body', INTERACTIVE_LIMITS.bodyMax, true);
  const header = v.text(input.header, 'header', INTERACTIVE_LIMITS.headerMax, false);
  const footer = v.text(input.footer, 'footer', INTERACTIVE_LIMITS.footerMax, false);
  const value = input.kind === 'buttons'
    ? validateButtons(v, input, body, header, footer)
    : validateList(v, input, body, header, footer);
  return value && v.errors.length === 0 ? { ok: true, value } : { ok: false, errors: v.errors };
}

export function isInteractivePayload(value: unknown): value is InteractivePayload {
  return validateInteractivePayload(value).ok;
}

export interface InteractiveChoice {
  id: string;
  title: string;
  description?: string;
  sectionTitle?: string;
}

/** Every tappable choice in display order, for buttons and lists alike. */
export function interactiveChoices(payload: InteractivePayload): InteractiveChoice[] {
  if (payload.kind === 'buttons') return payload.buttons.map((button) => ({ ...button }));
  return payload.sections.flatMap((section) =>
    section.rows.map((row) => ({ ...row, ...(section.title ? { sectionTitle: section.title } : {}) })));
}

/** Readable history rendering of a prompt, used where native buttons cannot render. */
export function renderInteractiveSummary(payload: InteractivePayload): string {
  const lines: string[] = [];
  if (payload.header) lines.push(payload.header);
  lines.push(payload.body);
  if (payload.kind === 'buttons') {
    for (const button of payload.buttons) lines.push(`• ${button.title}`);
  } else {
    for (const section of payload.sections) {
      if (section.title) lines.push(section.title);
      for (const row of section.rows) lines.push(`• ${row.title}${row.description ? ` — ${row.description}` : ''}`);
    }
  }
  if (payload.footer) lines.push(payload.footer);
  return lines.join('\n');
}

/**
 * Baileys fallback: the same choices as numbered text, so a customer can answer
 * with a number, the choice title, or its id — all parsed deterministically.
 */
export function renderInteractiveFallbackText(payload: InteractivePayload): string {
  const lines: string[] = [];
  if (payload.header) lines.push(payload.header);
  lines.push(payload.body, '');
  interactiveChoices(payload).forEach((choice, index) => {
    lines.push(`${index + 1}. ${choice.title}${choice.description ? ` — ${choice.description}` : ''}`);
  });
  if (payload.footer) lines.push('', payload.footer);
  lines.push('', 'رد برقم الاختيار أو بكتابة اسمه · Reply with the number or the choice name');
  return lines.join('\n');
}

const ARABIC_INDIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9'
};

/** Deterministic text-reply match: 1-based number, exact id, or exact title (case-insensitive). */
export function parseInteractiveTextReply(text: string, payload: InteractivePayload): InteractiveChoice | null {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  const choices = interactiveChoices(payload);
  const numeric = trimmed.replace(/[٠-٩]/g, (digit) => ARABIC_INDIC_DIGITS[digit] ?? digit);
  const numberMatch = /^(\d{1,2})[.)]?$/.exec(numeric);
  if (numberMatch) {
    const index = Number(numberMatch[1]) - 1;
    return choices[index] ?? null;
  }
  const byId = choices.find((choice) => choice.id === trimmed);
  if (byId) return byId;
  const lowered = trimmed.toLowerCase();
  return choices.find((choice) => choice.title.toLowerCase() === lowered) ?? null;
}

/** The exact Meta Cloud API request body for a validated payload. */
export function buildMetaInteractiveMessage(to: string, payload: InteractivePayload): Record<string, unknown> {
  const interactive: Record<string, unknown> = {
    type: payload.kind === 'buttons' ? 'button' : 'list',
    ...(payload.header ? { header: { type: 'text', text: payload.header } } : {}),
    body: { text: payload.body },
    ...(payload.footer ? { footer: { text: payload.footer } } : {}),
    action: payload.kind === 'buttons'
      ? { buttons: payload.buttons.map((button) => ({ type: 'reply', reply: { id: button.id, title: button.title } })) }
      : {
          button: payload.buttonLabel,
          sections: payload.sections.map((section) => ({
            ...(section.title ? { title: section.title } : {}),
            rows: section.rows.map((row) => ({
              id: row.id, title: row.title, ...(row.description ? { description: row.description } : {})
            }))
          }))
        }
  };
  return { messaging_product: 'whatsapp', to, type: 'interactive', interactive };
}

export type InteractiveTapKind = 'button_reply' | 'list_reply' | 'template_button' | 'text_fallback';

export interface InteractiveTap {
  tapKind: InteractiveTapKind;
  selectedId: string;
  selectedTitle: string;
  selectedDescription?: string;
}

function boundedTapText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && charCount(trimmed) <= max ? trimmed : undefined;
}

function exactTapId(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value || value !== value.trim() ||
      charCount(value) > max || hasControlCharacter(value)) return undefined;
  return value;
}

/**
 * Parses a Meta webhook message's interactive reply (button_reply / list_reply,
 * plus template quick-reply buttons) into a tap. Malformed shapes return null so
 * the transport can surface them as unsupported content instead of faking a tap.
 */
export function parseMetaInteractiveTap(message: unknown): InteractiveTap | null {
  if (!isRecord(message)) return null;
  if (message.type === 'button') {
    const button = isRecord(message.button) ? message.button : null;
    const selectedId = exactTapId(button?.payload, INTERACTIVE_LIMITS.buttonIdMax);
    if (!selectedId) return null;
    return {
      tapKind: 'template_button', selectedId,
      selectedTitle: boundedTapText(button?.text, INTERACTIVE_LIMITS.bodyMax) ?? selectedId
    };
  }
  if (message.type !== 'interactive' || !isRecord(message.interactive)) return null;
  const interactive = message.interactive;
  if (interactive.type === 'button_reply' && isRecord(interactive.button_reply)) {
    const selectedId = exactTapId(interactive.button_reply.id, INTERACTIVE_LIMITS.buttonIdMax);
    const selectedTitle = boundedTapText(interactive.button_reply.title, INTERACTIVE_LIMITS.bodyMax);
    return selectedId && selectedTitle ? { tapKind: 'button_reply', selectedId, selectedTitle } : null;
  }
  if (interactive.type === 'list_reply' && isRecord(interactive.list_reply)) {
    const selectedId = exactTapId(interactive.list_reply.id, INTERACTIVE_LIMITS.rowIdMax);
    const selectedTitle = boundedTapText(interactive.list_reply.title, INTERACTIVE_LIMITS.bodyMax);
    if (!selectedId || !selectedTitle) return null;
    const selectedDescription = boundedTapText(interactive.list_reply.description, INTERACTIVE_LIMITS.rowDescriptionMax);
    return { tapKind: 'list_reply', selectedId, selectedTitle, ...(selectedDescription ? { selectedDescription } : {}) };
  }
  return null;
}

/** A legacy Baileys tap plus the stanza id of the prompt it answered, when present. */
export interface BaileysInteractiveTap {
  tap: InteractiveTap;
  contextMessageId?: string;
}

const BAILEYS_LEGACY_TAP_KEYS = [
  'buttonsResponseMessage', 'templateButtonReplyMessage', 'listResponseMessage', 'interactiveResponseMessage'
] as const;

/** True when a Baileys proto message carries a legacy tap shape (valid or not). */
export function hasBaileysLegacyTapShape(message: unknown): boolean {
  return isRecord(message) && BAILEYS_LEGACY_TAP_KEYS.some((key) => isRecord(message[key]));
}

function baileysContextMessageId(holder: Record<string, unknown>): string | undefined {
  const context = isRecord(holder.contextInfo) ? holder.contextInfo : null;
  return boundedTapText(context?.stanzaId, INTERACTIVE_LIMITS.buttonIdMax);
}

/** Native-flow params ride as a JSON string; bound it before parsing, fail closed. */
const NATIVE_FLOW_PARAMS_MAX = 8192;

function parseNativeFlowTap(holder: Record<string, unknown>): InteractiveTap | null {
  const flow = isRecord(holder.nativeFlowResponseMessage) ? holder.nativeFlowResponseMessage : null;
  const paramsJson = flow?.paramsJson;
  if (typeof paramsJson !== 'string' || !paramsJson || charCount(paramsJson) > NATIVE_FLOW_PARAMS_MAX) return null;
  let params: unknown;
  try {
    params = JSON.parse(paramsJson);
  } catch {
    return null;
  }
  if (!isRecord(params)) return null;
  const selectedId = exactTapId(params.id, INTERACTIVE_LIMITS.buttonIdMax);
  if (!selectedId) return null;
  const body = isRecord(holder.body) ? holder.body : null;
  const selectedTitle = boundedTapText(params.display_text, INTERACTIVE_LIMITS.bodyMax)
    ?? boundedTapText(body?.text, INTERACTIVE_LIMITS.bodyMax)
    ?? selectedId;
  return { tapKind: 'button_reply', selectedId, selectedTitle };
}

/**
 * Parses a Baileys legacy tap (buttonsResponseMessage, templateButtonReplyMessage,
 * listResponseMessage, native-flow interactiveResponseMessage) into the same typed
 * tap contract as the Meta path. Malformed shapes return null so the transport can
 * surface them as unsupported content instead of faking a tap; id bounds and
 * control-character refusal mirror parseMetaInteractiveTap exactly.
 */
export function parseBaileysInteractiveTap(message: unknown): BaileysInteractiveTap | null {
  if (!isRecord(message)) return null;
  if (isRecord(message.buttonsResponseMessage)) {
    const holder = message.buttonsResponseMessage;
    const selectedId = exactTapId(holder.selectedButtonId, INTERACTIVE_LIMITS.buttonIdMax);
    if (!selectedId) return null;
    const contextMessageId = baileysContextMessageId(holder);
    return {
      tap: {
        tapKind: 'button_reply', selectedId,
        selectedTitle: boundedTapText(holder.selectedDisplayText, INTERACTIVE_LIMITS.bodyMax) ?? selectedId
      },
      ...(contextMessageId ? { contextMessageId } : {})
    };
  }
  if (isRecord(message.templateButtonReplyMessage)) {
    const holder = message.templateButtonReplyMessage;
    const selectedId = exactTapId(holder.selectedId, INTERACTIVE_LIMITS.buttonIdMax);
    if (!selectedId) return null;
    const contextMessageId = baileysContextMessageId(holder);
    return {
      tap: {
        tapKind: 'template_button', selectedId,
        selectedTitle: boundedTapText(holder.selectedDisplayText, INTERACTIVE_LIMITS.bodyMax) ?? selectedId
      },
      ...(contextMessageId ? { contextMessageId } : {})
    };
  }
  if (isRecord(message.listResponseMessage)) {
    const holder = message.listResponseMessage;
    const reply = isRecord(holder.singleSelectReply) ? holder.singleSelectReply : null;
    const selectedId = exactTapId(reply?.selectedRowId, INTERACTIVE_LIMITS.rowIdMax);
    if (!selectedId) return null;
    const contextMessageId = baileysContextMessageId(holder);
    const selectedDescription = boundedTapText(holder.description, INTERACTIVE_LIMITS.rowDescriptionMax);
    return {
      tap: {
        tapKind: 'list_reply', selectedId,
        selectedTitle: boundedTapText(holder.title, INTERACTIVE_LIMITS.bodyMax) ?? selectedId,
        ...(selectedDescription ? { selectedDescription } : {})
      },
      ...(contextMessageId ? { contextMessageId } : {})
    };
  }
  if (isRecord(message.interactiveResponseMessage)) {
    const holder = message.interactiveResponseMessage;
    const tap = parseNativeFlowTap(holder);
    if (!tap) return null;
    const contextMessageId = baileysContextMessageId(holder);
    return { tap, ...(contextMessageId ? { contextMessageId } : {}) };
  }
  return null;
}

export type InteractiveSelectionStatus = 'matched' | 'unknown_selection' | 'stale_prompt' | 'expired_prompt' | 'no_prompt';

/**
 * The deterministic intent a tap carries into automations and the moderator.
 * Only `matched` selections may drive deterministic actions; every other status
 * is recorded so the turn can fall back to ordinary text handling safely.
 */
export interface InteractiveSelection {
  status: InteractiveSelectionStatus;
  tapKind: InteractiveTapKind;
  selectedId: string;
  selectedTitle: string;
  selectedDescription?: string;
  promptMessageId?: string;
  promptIntentId?: string;
}

export interface InteractivePromptRef {
  intentId: string;
  nativeMessageId?: string;
  payload: InteractivePayload;
  sentAtMs: number;
  isLatest: boolean;
}

/**
 * Resolves a tap against its originating prompt. A superseded prompt is stale, a
 * prompt older than the TTL is expired, and an id the prompt never offered is
 * unknown — none of them may trigger the action a fresh tap would.
 */
export function resolveInteractiveTap(input: {
  tap: InteractiveTap;
  prompt: InteractivePromptRef | null;
  contextMessageId?: string;
  nowMs: number;
}): InteractiveSelection {
  const { tap, prompt, contextMessageId, nowMs } = input;
  const base: InteractiveSelection = {
    status: 'no_prompt', tapKind: tap.tapKind, selectedId: tap.selectedId, selectedTitle: tap.selectedTitle,
    ...(tap.selectedDescription ? { selectedDescription: tap.selectedDescription } : {}),
    ...(contextMessageId ? { promptMessageId: contextMessageId } : {})
  };
  if (!prompt || !contextMessageId || prompt.nativeMessageId !== contextMessageId) return base;
  const withPrompt: InteractiveSelection = {
    ...base,
    promptIntentId: prompt.intentId,
    ...(prompt.nativeMessageId ? { promptMessageId: prompt.nativeMessageId } : {})
  };
  if (!prompt.isLatest) return { ...withPrompt, status: 'stale_prompt' };
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(prompt.sentAtMs) ||
      prompt.sentAtMs <= 0 || prompt.sentAtMs > nowMs ||
      nowMs - prompt.sentAtMs >= INTERACTIVE_PROMPT_TTL_MS) {
    return { ...withPrompt, status: 'expired_prompt' };
  }
  const expectedTapKind = prompt.payload.kind === 'buttons' ? 'button_reply' : 'list_reply';
  if (tap.tapKind !== expectedTapKind) return { ...withPrompt, status: 'unknown_selection' };
  const choice = interactiveChoices(prompt.payload).find((entry) => entry.id === tap.selectedId);
  if (!choice) return { ...withPrompt, status: 'unknown_selection' };
  // The canonical title comes from our own prompt, never from the webhook echo.
  return {
    status: 'matched', tapKind: tap.tapKind, selectedId: choice.id, selectedTitle: choice.title,
    ...(choice.description ? { selectedDescription: choice.description } : {}),
    promptIntentId: prompt.intentId,
    ...(prompt.nativeMessageId ? { promptMessageId: prompt.nativeMessageId } : {})
  };
}

export interface NativeChoiceReceipt {
  kind: 'button_reply' | 'list_reply';
  optionId: string;
}

export function isNativeChoiceReceipt(value: unknown): value is NativeChoiceReceipt {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false;
  if (value.kind === 'button_reply') return exactTapId(value.optionId, INTERACTIVE_LIMITS.buttonIdMax) !== undefined;
  if (value.kind === 'list_reply') return exactTapId(value.optionId, INTERACTIVE_LIMITS.rowIdMax) !== undefined;
  return false;
}

export function toNativeChoiceReceipt(selection: InteractiveSelection): NativeChoiceReceipt | undefined {
  if (selection.status !== 'matched' || !selection.promptIntentId || !selection.promptMessageId) return undefined;
  const value = { kind: selection.tapKind, optionId: selection.selectedId };
  return isNativeChoiceReceipt(value) ? value : undefined;
}

const TAP_KINDS: readonly InteractiveTapKind[] = ['button_reply', 'list_reply', 'template_button', 'text_fallback'];
const SELECTION_STATUSES: readonly InteractiveSelectionStatus[] = ['matched', 'unknown_selection', 'stale_prompt', 'expired_prompt', 'no_prompt'];

/** Shape guard for persisted selections (message rows, inbound job payloads). */
export function isInteractiveSelection(value: unknown): value is InteractiveSelection {
  if (!isRecord(value)) return false;
  return SELECTION_STATUSES.some((status) => status === value.status) &&
    TAP_KINDS.some((kind) => kind === value.tapKind) &&
    typeof value.selectedId === 'string' && value.selectedId.length > 0 &&
    typeof value.selectedTitle === 'string' && value.selectedTitle.length > 0 &&
    (value.selectedDescription === undefined || typeof value.selectedDescription === 'string') &&
    (value.promptMessageId === undefined || typeof value.promptMessageId === 'string') &&
    (value.promptIntentId === undefined || typeof value.promptIntentId === 'string');
}
