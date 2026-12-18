import { expect, spyOn, test } from 'bun:test';
import { api } from '../src/api/client';

const chatId = '201000001234@s.whatsapp.net';
const key = 'owner-choice-fixture';
const payload = {
  kind: 'buttons' as const,
  body: 'Select a color',
  buttons: [{ id: 'green', title: 'Green' }]
};

test('sends only the validated payload and caller-owned idempotency key, retaining uncertainty', async () => {
  const ambiguous = { success: false, state: 'uncertain', intentId: 'fixture-intent', needsReconciliation: true };
  const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(ambiguous, { status: 202 }));
  try {
    expect(await api.sendInteractive(chatId, payload, key)).toEqual(ambiguous);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('/api/chats/201000001234%40s.whatsapp.net/interactive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      redirect: 'error',
      body: JSON.stringify({ payload })
    });
  } finally {
    fetcher.mockRestore();
  }
});

test('rejects inconsistent accepted or uncertain responses and never silently retries HTTP failures', async () => {
  const fetcher = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ success: false, state: 'accepted', intentId: 'fixture', needsReconciliation: false }))
    .mockResolvedValueOnce(Response.json({ success: false, state: 'uncertain', intentId: 'fixture', needsReconciliation: false }))
    .mockResolvedValueOnce(Response.json({ error: 'Current recipient identity is unavailable' }, { status: 409 }));
  try {
    await expect(api.sendInteractive(chatId, payload, key)).rejects.toThrow('invalid response body');
    await expect(api.sendInteractive(chatId, payload, key)).rejects.toThrow('invalid response body');
    await expect(api.sendInteractive(chatId, payload, key)).rejects.toMatchObject({ status: 409 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    fetcher.mockRestore();
  }
});

test('does not contact the server for invalid payloads or empty idempotency keys', async () => {
  const fetcher = spyOn(globalThis, 'fetch');
  try {
    await expect(api.sendInteractive(chatId, { ...payload, buttons: [] }, key)).rejects.toMatchObject({ status: 400 });
    await expect(api.sendInteractive(chatId, payload, ' ')).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    fetcher.mockRestore();
  }
});
