import { useSyncExternalStore } from 'react';
import { ConfirmAction } from './ToolDialog';
import { currentConfirm, settleConfirm, subscribeConfirm } from './confirm';

const serverSnapshot = () => undefined;

/** Mount once under the locale provider; renders queued confirmDialog() requests one at a time. */
export function ConfirmHost() {
  const current = useSyncExternalStore(subscribeConfirm, currentConfirm, serverSnapshot);
  if (!current) return null;
  return <ConfirmAction key={current.id} title={current.title} description={current.description}
    confirmLabel={current.confirmLabel} tone={current.tone}
    onClose={() => settleConfirm(false)} onConfirm={() => settleConfirm(true)} />;
}
