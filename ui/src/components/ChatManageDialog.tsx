import type { Dispatch, SetStateAction } from 'react';
import { Trash2, X } from 'lucide-react';
import type { ChatSummary } from '../api/types';
import { api } from '../api/client';
import { useLocale } from '../locale-context';
import { useModalDismiss } from '../hooks/useModalDismiss';

export interface ChatManageDialogProps {
  chat: ChatSummary;
  onClose: () => void;
  onBack: () => void;
  onError: (message: string) => void;
  /** Owned by the thread, so a request still running keeps both actions disabled after a reopen. */
  actionLoading: boolean;
  setActionLoading: Dispatch<SetStateAction<boolean>>;
  onDeleteChat?: (chatId: string) => Promise<void>;
  onClearMessages?: (chatId: string) => Promise<void>;
}

/** The chat thread's manage-data dialog: clear the messages or delete the conversation. */
export function ChatManageDialog({
  chat, onClose, onBack, onError: setError, actionLoading, setActionLoading, onDeleteChat, onClearMessages,
}: ChatManageDialogProps) {
  const { tr } = useLocale();
  const manageDialogRef = useModalDismiss(true, onClose);
  return (
    <div
      className="wa-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <dialog
        className="wa-modal"
        ref={manageDialogRef}
        open
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="chat-manage-title"
        style={{ position: 'relative', margin: 0, maxHeight: 'min(90dvh, 720px)', overflowY: 'auto' }}
      >
        <div className="wa-modal-header">
          <div className="wa-modal-heading">
            <span className="wa-modal-icon" style={{ background: 'var(--fy-rose-bg)', color: 'var(--fy-danger-text)' }}>
              <Trash2 size={20} />
            </span>
            <div>
              <h2 id="chat-manage-title">{tr('إدارة بيانات المحادثة', 'Manage conversation data')}</h2>
              <p dir="auto">{chat.name}</p>
            </div>
          </div>
          <button
            type="button"
            className="wa-icon-button"
            onClick={() => onClose()}
            aria-label={tr('إلغاء', 'Close')}
          >
            <X size={20} />
          </button>
        </div>
        <div className="wa-modal-content">
          <p style={{ fontSize: '12px', color: 'var(--wa-muted)', margin: '0 0 16px', lineHeight: '1.6' }}>
            {tr(
              'يمكنك مسح سجل الرسائل فقط للبدء من جديد مع بقاء جهة الاتصال والذاكرة، أو حذف المحادثة بالكامل من قاعدة البيانات.',
              'You can clear messages to start fresh while preserving the contact, or delete the conversation thread completely.'
            )}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <button
              type="button"
              className="wa-ps-button wa-ps-button-quiet"
              style={{ justifyContent: 'flex-start', padding: '12px 14px' }}
              disabled={actionLoading}
              onClick={async () => {
                setActionLoading(true);
                try {
                  if (onClearMessages) {
                    await onClearMessages(chat.id);
                  } else {
                    await api.clearChatMessages(chat.id);
                  }
                  onClose();
                } catch {
                  setError(tr('فشل مسح الرسائل', 'Failed to clear messages'));
                } finally {
                  setActionLoading(false);
                }
              }}
            >
              <Trash2 size={16} />
              <span>{tr('مسح الرسائل فقط', 'Clear messages only')}</span>
            </button>
            <button
              type="button"
              className="wa-ps-button wa-ps-button-danger"
              style={{ justifyContent: 'flex-start', padding: '12px 14px' }}
              disabled={actionLoading}
              onClick={async () => {
                setActionLoading(true);
                try {
                  if (onDeleteChat) {
                    await onDeleteChat(chat.id);
                  } else {
                    await api.deleteChat(chat.id);
                  }
                  onClose();
                  onBack();
                } catch {
                  setError(tr('فشل حذف المحادثة', 'Failed to delete chat'));
                } finally {
                  setActionLoading(false);
                }
              }}
            >
              <Trash2 size={16} />
              <span>{tr('حذف المحادثة بالكامل', 'Delete conversation completely')}</span>
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
