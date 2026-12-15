import { describe, expect, it } from 'bun:test';
import { confirmDialog, confirmThen, currentConfirm, settleConfirm, subscribeConfirm } from '../src/components/confirm';

describe('in-app confirmation queue', () => {
  it('fails closed when no host is mounted', async () => {
    expect(await confirmDialog({ title: 'Delete?', confirmLabel: 'Delete' })).toBe(false);
  });

  it('shows one request at a time and resolves each with the user choice', async () => {
    const unsubscribe = subscribeConfirm(() => undefined);
    try {
      const first = confirmDialog({ title: 'Delete A?', confirmLabel: 'Delete' });
      const second = confirmDialog({ title: 'Delete B?', confirmLabel: 'Delete' });
      expect(currentConfirm()?.title).toBe('Delete A?');
      settleConfirm(true);
      expect(await first).toBe(true);
      expect(currentConfirm()?.title).toBe('Delete B?');
      settleConfirm(false);
      expect(await second).toBe(false);
      expect(currentConfirm()).toBeUndefined();
    } finally { unsubscribe(); }
  });

  it('runs the confirmed action only after confirmation, and cancels pending requests on unmount', async () => {
    const unsubscribe = subscribeConfirm(() => undefined);
    let ran = 0;
    confirmThen({ title: 'Send?', confirmLabel: 'Send' }, () => { ran++; });
    await Promise.resolve();
    expect(ran).toBe(0);
    settleConfirm(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ran).toBe(1);
    const dropped = confirmDialog({ title: 'Revoke?', confirmLabel: 'Revoke' });
    unsubscribe();
    expect(await dropped).toBe(false);
  });
});
