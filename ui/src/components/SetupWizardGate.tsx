import { useEffect, useState } from 'react';
import { setupApi, type SetupStateView } from '../api/setup';
import { useLocale } from '../locale-context';
import { SetupChecklistPanel } from './SetupChecklistPanel';

/** #927: opens the setup checklist by itself only when the server says this is a fresh install. */
export function SetupWizardGate() {
  const { tr } = useLocale();
  const [state, setState] = useState<SetupStateView | null>(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const fetchState = async () => {
      try {
        const next = await setupApi.state({ signal: controller.signal });
        if (!controller.signal.aborted) setState(next);
      } catch {
        // Without the checklist the cockpit still works; the wizard simply stays closed.
      }
    };
    void fetchState();
    return () => controller.abort();
  }, []);

  if (!open || !state?.showWizard) return null;
  return (
    <div className="wa-modal-backdrop">
      <dialog open className="wa-modal" aria-label={tr('أهلا، يلا نجهّز الحساب', 'Welcome, let us set things up')}>
        <SetupChecklistPanel initialState={state} onClose={() => setOpen(false)} />
      </dialog>
    </div>
  );
}
