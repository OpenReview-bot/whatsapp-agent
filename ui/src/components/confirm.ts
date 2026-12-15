/**
 * App-wide, promise-based confirmation rendered by <ConfirmHost/> with the in-app
 * <ConfirmAction> dialog, replacing the browser's native confirm(). Usage:
 *   if (!(await confirmDialog({ title, confirmLabel, tone: 'danger' }))) return;
 */
export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel: string;
  /** 'danger' for deletions, revocations and anything that sends messages; 'default' otherwise. */
  tone?: 'danger' | 'default';
}

export interface PendingConfirm extends ConfirmOptions { id: number; resolve: (confirmed: boolean) => void }

let queue: PendingConfirm[] = [];
let nextId = 1;
let hostCount = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  // Fail closed: without a mounted host nobody can see the question, so nothing proceeds.
  if (hostCount === 0) {
    console.error('confirmDialog called without a mounted <ConfirmHost/>; treating as cancelled');
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    queue = [...queue, { ...options, id: nextId++, resolve }];
    emit();
  });
}

/** Fire-and-forget form for event handlers: runs `onConfirm` only after the user confirms. */
export function confirmThen(options: ConfirmOptions, onConfirm: () => void): void {
  const run = async () => { if (await confirmDialog(options)) onConfirm(); };
  void run();
}

export function settleConfirm(confirmed: boolean): void {
  const [current, ...rest] = queue;
  if (!current) return;
  queue = rest;
  emit();
  current.resolve(confirmed);
}

export function subscribeConfirm(listener: () => void): () => void {
  listeners.add(listener);
  hostCount++;
  return () => {
    listeners.delete(listener);
    hostCount--;
    if (hostCount === 0 && queue.length) {
      const dropped = queue;
      queue = [];
      for (const item of dropped) item.resolve(false);
    }
  };
}

export const currentConfirm = (): PendingConfirm | undefined => queue[0];
