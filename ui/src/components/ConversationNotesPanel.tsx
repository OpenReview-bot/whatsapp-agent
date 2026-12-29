import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Lock, Pencil, Plus, StickyNote, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import type { ConversationNoteView } from '../api/types';
import { useLocale } from '../locale-context';

const MAX_NOTE_CHARS = 4_000;

export type NotesPanelState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'loaded'; notes: ConversationNoteView[]; currentActorId: string; nextCursor?: string | null };

interface ConversationNotesPanelProps {
  chatId: string;
  onClose: () => void;
  /** Optional initial state for SSR tests; runtime always fetches from the API. */
  initialState?: NotesPanelState;
}

function formatTimestamp(ms: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function ConversationNotesPanel({ chatId, onClose, initialState }: ConversationNotesPanelProps) {
  const { tr, language } = useLocale();
  const locale = language === 'ar' ? 'ar-EG' : 'en-US';
  const [state, setState] = useState<NotesPanelState>(initialState ?? { kind: 'loading' });
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [actionError, setActionError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadNotes = useCallback(async (signal?: AbortSignal) => {
    setState((prev) => (prev.kind === 'loaded' ? prev : { kind: 'loading' }));
    setActionError('');
    try {
      const res = await api.listChatNotes(chatId, { signal });
      if (!signal?.aborted) {
        setState({
          kind: 'loaded',
          notes: res.notes,
          currentActorId: res.currentActorId,
          nextCursor: res.nextCursor ?? null,
        });
      }
    } catch {
      if (!signal?.aborted) setState({ kind: 'error' });
    }
  }, [chatId]);

  useEffect(() => {
    if (initialState) return undefined;
    const controller = new AbortController();
    const fetchNotes = async () => {
      try {
        const res = await api.listChatNotes(chatId, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setState({
            kind: 'loaded',
            notes: res.notes,
            currentActorId: res.currentActorId,
            nextCursor: res.nextCursor ?? null,
          });
        }
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    };
    void fetchNotes();
    return () => controller.abort();
  }, [chatId, initialState]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || saving || state.kind !== 'loaded') return;
    setSaving(true);
    setActionError('');
    try {
      const { note } = await api.createChatNote(chatId, trimmed);
      setState((prev) =>
        prev.kind === 'loaded'
          ? { ...prev, notes: [note, ...prev.notes] }
          : prev,
      );
      setDraft('');
    } catch {
      setActionError(tr('تعذّر حفظ الملاحظة. حاول مرة تانية', 'Could not save the note. Try again'));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEdit = async (noteId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setActionError('');
    try {
      const { note } = await api.updateChatNote(chatId, noteId, trimmed);
      setState((prev) =>
        prev.kind === 'loaded'
          ? { ...prev, notes: prev.notes.map((item) => (item.id === note.id ? note : item)) }
          : prev,
      );
      setEditingId(null);
      setEditDraft('');
    } catch {
      setActionError(tr('تعذّر تعديل الملاحظة', 'Could not update the note'));
    } finally {
      setSaving(false);
    }
  };

  const handleLoadMore = async () => {
    if (state.kind !== 'loaded' || !state.nextCursor || loadingMore || saving) return;
    setLoadingMore(true);
    setActionError('');
    try {
      const res = await api.listChatNotes(chatId, { before: state.nextCursor });
      setState((prev) => {
        if (prev.kind !== 'loaded') return prev;
        const existing = new Set(prev.notes.map((item) => item.id));
        const older = res.notes.filter((item) => !existing.has(item.id));
        return {
          ...prev,
          notes: [...prev.notes, ...older],
          nextCursor: res.nextCursor ?? null,
        };
      });
    } catch {
      setActionError(tr('تعذّر تحميل ملاحظات أقدم', 'Could not load older notes'));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleDelete = async (noteId: string) => {
    if (saving) return;
    if (confirmDeleteId !== noteId) {
      setConfirmDeleteId(noteId);
      return;
    }
    setSaving(true);
    setActionError('');
    try {
      await api.deleteChatNote(chatId, noteId);
      setState((prev) =>
        prev.kind === 'loaded'
          ? { ...prev, notes: prev.notes.filter((item) => item.id !== noteId) }
          : prev,
      );
      setConfirmDeleteId(null);
    } catch {
      setActionError(tr('تعذّر حذف الملاحظة', 'Could not delete the note'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      id="wa-internal-notes"
      className="wa-internal-notes"
      aria-label={tr('ملاحظات داخلية', 'Internal notes')}
    >
      <div className="wa-internal-notes-head">
        <div className="wa-internal-notes-title">
          <StickyNote size={15} aria-hidden="true" />
          <strong>{tr('ملاحظات داخلية', 'Internal notes')}</strong>
          <span className="wa-internal-notes-privacy">
            <Lock size={12} aria-hidden="true" />
            <span>{tr('داخلية فقط — لا تصل للعميل أو النموذج', 'Internal only — never sent to customer or model')}</span>
          </span>
        </div>
        <button
          type="button"
          className="wa-icon-button"
          onClick={onClose}
          aria-label={tr('إغلاق الملاحظات الداخلية', 'Close internal notes')}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {state.kind === 'loading' && (
        <p className="wa-internal-notes-status">{tr('جارٍ تحميل الملاحظات…', 'Loading internal notes…')}</p>
      )}

      {state.kind === 'error' && (
        <div className="wa-internal-notes-status" role="alert">
          <span>{tr('تعذّر تحميل الملاحظات الداخلية', 'Could not load internal notes')}</span>
          <button type="button" className="wa-internal-notes-btn" onClick={() => void loadNotes()}>
            {tr('إعادة المحاولة', 'Retry')}
          </button>
        </div>
      )}

      {state.kind === 'loaded' && (
        <>
          <form className="wa-internal-notes-form" onSubmit={(e) => void handleCreate(e)}>
            <textarea
              rows={2}
              value={draft}
              maxLength={MAX_NOTE_CHARS}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={tr('أضف ملاحظة داخلية (مثلاً: اتصلت بيه، منتظر المستندات…)', 'Add an internal note (e.g. called, waiting on documents…)')}
              aria-label={tr('نص الملاحظة الداخلية', 'Internal note text')}
              disabled={saving}
              dir="auto"
            />
            <button
              type="submit"
              className="wa-internal-notes-btn is-primary"
              disabled={saving || !draft.trim()}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{tr('إضافة ملاحظة', 'Add note')}</span>
            </button>
          </form>

          {actionError && <p className="wa-inline-error" role="alert">{actionError}</p>}

          {state.notes.length === 0 ? (
            <p className="wa-internal-notes-status">{tr('لا توجد ملاحظات داخلية بعد', 'No internal notes yet')}</p>
          ) : (
            <ul className="wa-internal-notes-list">
              {state.notes.map((note) => {
                const isCreator = note.authorId === state.currentActorId;
                const isEditing = editingId === note.id;
                const isEdited = note.updatedAt > note.createdAt;
                return (
                  <li key={note.id} className="wa-internal-note-row">
                    {isEditing ? (
                      <div className="wa-internal-note-edit">
                        <textarea
                          rows={2}
                          value={editDraft}
                          maxLength={MAX_NOTE_CHARS}
                          onChange={(event) => setEditDraft(event.target.value)}
                          aria-label={tr('تعديل الملاحظة الداخلية', 'Edit internal note')}
                          disabled={saving}
                          dir="auto"
                        />
                        <div className="wa-internal-note-actions">
                          <button
                            type="button"
                            className="wa-internal-notes-btn is-primary"
                            disabled={saving || !editDraft.trim()}
                            onClick={() => void handleSaveEdit(note.id)}
                          >
                            <Check size={13} aria-hidden="true" />
                            <span>{tr('حفظ', 'Save')}</span>
                          </button>
                          <button
                            type="button"
                            className="wa-internal-notes-btn"
                            disabled={saving}
                            onClick={() => { setEditingId(null); setEditDraft(''); }}
                          >
                            <X size={13} aria-hidden="true" />
                            <span>{tr('إلغاء', 'Cancel')}</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="wa-internal-note-body" dir="auto">{note.body}</p>
                        <div className="wa-internal-note-meta">
                          <span dir="auto">{note.authorId}</span>
                          <time dateTime={new Date(note.createdAt).toISOString()}>
                            {formatTimestamp(note.createdAt, locale)}
                          </time>
                          {isEdited && <span>{tr('(معدّلة)', '(edited)')}</span>}
                          {isCreator && (
                            <span className="wa-internal-note-actions">
                              <button
                                type="button"
                                className="wa-internal-note-icon-btn"
                                data-note-action="edit"
                                disabled={saving}
                                aria-label={tr('تعديل الملاحظة', 'Edit note')}
                                onClick={() => { setEditingId(note.id); setEditDraft(note.body); setConfirmDeleteId(null); }}
                              >
                                <Pencil size={13} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="wa-internal-note-icon-btn"
                                data-note-action="delete"
                                disabled={saving}
                                aria-label={confirmDeleteId === note.id
                                  ? tr('تأكيد حذف الملاحظة', 'Confirm delete note')
                                  : tr('حذف الملاحظة', 'Delete note')}
                                onClick={() => void handleDelete(note.id)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                {confirmDeleteId === note.id && (
                                  <span>{tr('تأكيد', 'Confirm')}</span>
                                )}
                              </button>
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {state.nextCursor && (
            <button
              type="button"
              className="wa-internal-notes-btn"
              data-note-action="load-more"
              disabled={loadingMore || saving}
              onClick={() => void handleLoadMore()}
            >
              {loadingMore
                ? tr('جارٍ التحميل…', 'Loading…')
                : tr('تحميل ملاحظات أقدم', 'Load older notes')}
            </button>
          )}
        </>
      )}
    </section>
  );
}
