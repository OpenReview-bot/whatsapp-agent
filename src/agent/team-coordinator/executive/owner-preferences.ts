import type { Database } from 'bun:sqlite';
import { EXECUTIVE_DRAFT_PURPOSES, type AgentDraft, type ExecutiveDraftOrigin } from '../../../domain/types';
import type { ModerationFeedbackEvent } from '../../../ai/reflection-engine';
import { isRecord } from '../../../domain/sqlite-values';

/**
 * #308: how the owner likes messages to the team written, learned from their edits to executive
 * drafts and editable by them. It lives in the executive database, apart from the customer-reply
 * learning, which reads chats with customers.
 */
export type PreferenceType = 'tone' | 'content' | 'timing';
export const PREFERENCE_TYPES: readonly PreferenceType[] = ['tone', 'content', 'timing'];
export const MAX_PREFERENCE_LENGTH = 500;
/** The prompt carries at most this many characters of preferences. */
const MAX_PROMPT_PREFERENCES = 2000;
/** Unreflected edits kept; older ones are dropped first. */
const MAX_PENDING_EDITS = 200;

export const OWNER_PREFERENCES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS executive_draft_edits (
    draft_id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    employee_chat_id TEXT NOT NULL,
    original TEXT NOT NULL,
    revised TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    reflected_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS executive_preferences (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('tone', 'content', 'timing')),
    employee_chat_id TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (type, employee_chat_id)
  );
  CREATE TABLE IF NOT EXISTS executive_preference_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    learn_from_edits INTEGER NOT NULL DEFAULT 1
  );
`;

export interface ExecutiveDraftEdit {
  draftId: string;
  purpose: ExecutiveDraftOrigin['purpose'];
  employeeChatId: string;
  original: string;
  revised: string;
  createdAt: number;
}

export interface OwnerPreference {
  id: string;
  type: PreferenceType;
  /** null for a preference that holds for the whole team. */
  employeeChatId: string | null;
  text: string;
  updatedAt: number;
}

export const isPreferenceType = (value: unknown): value is PreferenceType =>
  PREFERENCE_TYPES.some((type) => type === value);

export class ExecutivePreferenceStore {
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) {}

  isLearning(): boolean {
    const row = this.db.query('SELECT learn_from_edits FROM executive_preference_settings WHERE id = 1').get();
    return !(isRecord(row) && row.learn_from_edits === 0);
  }

  /** Off also drops the edits kept for learning, so nothing the owner wrote is learned later. */
  setLearning(enabled: boolean): void {
    this.db.transaction(() => {
      this.db.query(`INSERT INTO executive_preference_settings (id, learn_from_edits) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET learn_from_edits = excluded.learn_from_edits`).run(enabled ? 1 : 0);
      if (!enabled) this.db.run('DELETE FROM executive_draft_edits WHERE reflected_at IS NULL');
    })();
  }

  /** Keeps one owner edit for the reflection step; a second save of the same draft changes nothing. */
  recordEdit(edit: Omit<ExecutiveDraftEdit, 'createdAt'>): void {
    if (!this.isLearning()) return;
    this.db.query(`INSERT OR IGNORE INTO executive_draft_edits (draft_id, purpose, employee_chat_id, original, revised, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(edit.draftId, edit.purpose, edit.employeeChatId, edit.original, edit.revised, this.now());
    this.db.query(`DELETE FROM executive_draft_edits WHERE reflected_at IS NULL AND draft_id NOT IN (
      SELECT draft_id FROM executive_draft_edits WHERE reflected_at IS NULL ORDER BY created_at DESC LIMIT ?
    )`).run(MAX_PENDING_EDITS);
  }

  /** Edits not yet reflected on, oldest first; none while learning is off. */
  listEdits(): ExecutiveDraftEdit[] {
    if (!this.isLearning()) return [];
    return this.db.query('SELECT * FROM executive_draft_edits WHERE reflected_at IS NULL ORDER BY created_at, draft_id').all()
      .flatMap((row) => {
        const edit = decodeEdit(row);
        return edit ? [edit] : [];
      });
  }

  /** Sets the one text for a type, for the whole team or one employee. */
  setPreference(input: { type: PreferenceType; employeeChatId?: string | null; text: string }): OwnerPreference {
    const text = input.text.trim();
    if (!text || text.length > MAX_PREFERENCE_LENGTH) {
      throw new RangeError(`A preference holds 1 to ${MAX_PREFERENCE_LENGTH} characters`);
    }
    const employee = input.employeeChatId?.trim() ?? '';
    const now = this.now();
    this.db.query(`INSERT INTO executive_preferences (id, type, employee_chat_id, text, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(type, employee_chat_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`)
      .run(crypto.randomUUID(), input.type, employee, text, now);
    const saved = this.listPreferences().find((preference) => preference.type === input.type && (preference.employeeChatId ?? '') === employee);
    if (!saved) throw new Error('Preference was not saved');
    return saved;
  }

  listPreferences(): OwnerPreference[] {
    return this.db.query('SELECT * FROM executive_preferences ORDER BY employee_chat_id, type').all()
      .flatMap((row) => {
        const preference = decodePreference(row);
        return preference ? [preference] : [];
      });
  }

  deletePreference(id: string): boolean {
    return this.db.query('DELETE FROM executive_preferences WHERE id = ?').run(id).changes > 0;
  }

  /**
   * The lines a prompt that writes to the team reads: the owner's preferences of the given types,
   * team-wide first, then for each employee still on the roster, by name. A preference for someone
   * no longer on the roster stays listed for the owner but is left out of prompts, and a line that
   * would pass the size cap is skipped so later ones still fit.
   */
  promptLines(types: readonly PreferenceType[], rosterName: (chatId: string) => string | undefined): string[] {
    const lines: string[] = [];
    let size = 0;
    const preferences = this.listPreferences().filter((preference) => types.includes(preference.type));
    const ordered = [...preferences.filter((p) => !p.employeeChatId), ...preferences.filter((p) => p.employeeChatId)];
    for (const preference of ordered) {
      const name = preference.employeeChatId ? rosterName(preference.employeeChatId) : undefined;
      if (preference.employeeChatId && !name) continue;
      const line = `- ${name ? `For ${name}` : 'For everyone'} (${preference.type}): ${preference.text}`;
      if (size + line.length > MAX_PROMPT_PREFERENCES) continue;
      size += line.length;
      lines.push(line);
    }
    return lines;
  }
}

function decodeEdit(value: unknown): ExecutiveDraftEdit | undefined {
  if (!isRecord(value)) return undefined;
  const purpose = EXECUTIVE_DRAFT_PURPOSES.find((candidate) => candidate === value.purpose);
  if (!purpose || typeof value.draft_id !== 'string' || typeof value.employee_chat_id !== 'string' ||
    typeof value.original !== 'string' || typeof value.revised !== 'string' || typeof value.created_at !== 'number') return undefined;
  return {
    draftId: value.draft_id, purpose, employeeChatId: value.employee_chat_id,
    original: value.original, revised: value.revised, createdAt: value.created_at,
  };
}

function decodePreference(value: unknown): OwnerPreference | undefined {
  if (!isRecord(value)) return undefined;
  if (!isPreferenceType(value.type) || typeof value.id !== 'string' || typeof value.employee_chat_id !== 'string' ||
    typeof value.text !== 'string' || typeof value.updated_at !== 'number') return undefined;
  return {
    id: value.id, type: value.type, employeeChatId: value.employee_chat_id || null,
    text: value.text, updatedAt: value.updated_at,
  };
}

/**
 * Spaces at the ends of a line or repeated inside it are not an edit, since a dashboard field can add
 * or drop them; a new line break is, since it changes the layout the contact reads.
 */
const words = (text: string): string => text.replace(/\r\n?/g, '\n').split('\n')
  .map((line) => line.trim().replace(/[ \t]+/g, ' ')).join('\n').trim();

/**
 * #308: where the owner's decision on a draft is learned. An executive draft (a message to an
 * employee) teaches the executive assistant, and only an edit carries anything to learn; it never
 * reaches the customer-reply learning of the employee's chat. A customer draft is learned as before.
 */
export function recordDraftDecision(input: {
  draft: AgentDraft;
  outcome: 'approved' | 'rejected';
  revisedReply?: string;
  reflectionWorker?: { recordModerationFeedback: (feedback: ModerationFeedbackEvent) => void };
  preferences?: Pick<ExecutivePreferenceStore, 'recordEdit'>;
  note?: string;
}): void {
  const { draft } = input;
  const edited = input.outcome === 'approved' && input.revisedReply !== undefined && words(input.revisedReply) !== words(draft.proposedReply);
  if (draft.executive) {
    if (edited && input.revisedReply !== undefined) {
      input.preferences?.recordEdit({
        draftId: draft.id, purpose: draft.executive.purpose, employeeChatId: draft.executive.employeeChatId,
        original: draft.proposedReply, revised: input.revisedReply,
      });
    }
    return;
  }
  const worker = input.reflectionWorker;
  if (!worker) return;
  if (input.outcome === 'rejected') {
    worker.recordModerationFeedback({
      chatId: draft.chatId, draftId: draft.id, feedbackType: 'rejected', originalReply: draft.proposedReply,
      humanNote: input.note ?? 'Operator rejected draft',
    });
  } else if (edited) {
    worker.recordModerationFeedback({
      chatId: draft.chatId, draftId: draft.id, feedbackType: 'edited', originalReply: draft.proposedReply,
      revisedReply: input.revisedReply, humanNote: input.note ?? 'Operator revised draft prior to approval',
    });
  } else {
    worker.recordModerationFeedback({
      chatId: draft.chatId, draftId: draft.id, feedbackType: 'approved', originalReply: draft.proposedReply,
      humanNote: input.note ?? 'Operator approved draft as-is',
    });
  }
}
