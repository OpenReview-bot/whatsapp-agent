import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useLocale } from '../locale-context';

interface ToolDialogProps {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
  wide?: boolean;
  busy?: boolean;
  className?: string;
}

/** The top-layer dialog makes the page inert; wrapTabFocus keeps Tab inside it. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * #228: a modal <dialog> makes the page inert, but Tab past the last control still leaves for the
 * browser's own controls. Wrapping keeps a keyboard user inside the dialog, as AGENTS.md asks.
 */
function wrapTabFocus(event: KeyboardEvent<HTMLDialogElement>): void {
  // A dialog nested inside this one handles its own keys.
  if (event.key !== 'Tab' || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('dialog') !== event.currentTarget) return;
  const dialog = event.currentTarget;
  const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((element) => element.closest('dialog') === dialog && element.getClientRects().length > 0);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) return;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !dialog.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function ToolDialog({ title, description, onClose, children, footer, wide, busy, className }: ToolDialogProps) {
  const { tr, direction } = useLocale();
  const titleId = useId();
  const descriptionId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return (
    <dialog ref={ref} className={['wa-tool-dialog', wide && 'wa-tool-wide', className].filter(Boolean).join(' ')} dir={direction}
      aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }} onKeyDown={wrapTabFocus}>
      <div className="wa-tool-shell">
        <div className="wa-tool-header">
          <div><h2 id={titleId}>{title}</h2>{description && <p id={descriptionId}>{description}</p>}</div>
          <button type="button" className="wa-tool-close" aria-label={tr('إغلاق', 'Close')} disabled={busy} onClick={onClose}><X size={20} /></button>
        </div>
        <div className="wa-tool-body">{children}</div>
        <div className="wa-tool-footer">{footer}</div>
      </div>
    </dialog>
  );
}

interface ConfirmActionProps {
  title: string;
  description?: string;
  confirmLabel: string;
  tone?: 'danger' | 'default';
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmAction({ title, description, confirmLabel, tone = 'danger', onConfirm, onClose }: ConfirmActionProps) {
  const { tr } = useLocale();
  return <ToolDialog title={title} description={description} onClose={onClose} className="wa-confirm-dialog" footer={<>
    <button type="button" className="wa-tool-button" onClick={onClose}>{tr('إلغاء', 'Cancel')}</button>
    <button type="button" className={tone === 'danger' ? 'wa-tool-button wa-tool-danger' : 'wa-tool-button wa-tool-primary'} onClick={onConfirm}>{confirmLabel}</button>
  </>}><p className="wa-tool-note">{tr('لن يتم تنفيذ الإجراء قبل تأكيدك.', 'Nothing will change until you confirm.')}</p></ToolDialog>;
}
