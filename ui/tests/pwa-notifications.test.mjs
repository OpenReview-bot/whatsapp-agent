import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #1058 slice 2: local notifications are opt-in per kind, carry no customer data, and are deduped and capped.

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { alertFor, createOwnerNotifier, readNotificationPrefs, saveNotificationPrefs, NOTIFICATIONS_PER_MINUTE } = await vite.ssrLoadModule('/src/pwa/notifications.ts');
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { DeviceNotificationsSection } = await vite.ssrLoadModule('/src/components/DeviceNotificationsSection.tsx');

const ALL_ON = { drafts: true, calls: true, handoffs: true, connection: true };
const CUSTOMER_TEXT = 'عايز أعرف سعر الباقة، رقمي 01012345678';

function notifier({ prefs = ALL_ON, permission = 'granted', clock = { now: 1_000 } } = {}) {
  const shown = [];
  const notify = createOwnerNotifier({
    permission: () => permission,
    show: (title, tag) => shown.push({ title, tag }),
    prefs: () => prefs,
    language: () => 'en',
    now: () => clock.now,
  });
  return { notify, shown, clock };
}

await test('a draft, a missed call, a stand-down and a disconnect each become one alert, without customer data', () => {
  const { notify, shown } = notifier();
  notify('new_draft', { id: 'd-1', chatId: '201012345678@s.whatsapp.net', text: CUSTOMER_TEXT, status: 'pending' });
  notify('call_updated', { callId: 'c-1', chatId: '201012345678@s.whatsapp.net', status: 'timeout', isGroup: false });
  notify('automation_standdown', { chatId: '201012345678@s.whatsapp.net', messageId: 'm-1', reason: CUSTOMER_TEXT });
  notify('state_change', { state: 'disconnected', updatedAt: 5 });
  assert.deepEqual(shown.map((item) => item.tag), ['draft:d-1', 'call:c-1', 'standdown:m-1', 'state:disconnected:5']);
  for (const item of shown) {
    assert.doesNotMatch(JSON.stringify(item), /\d{6,}|باقة|whatsapp\.net/);
  }
});

await test('answered calls, group calls, other events and connected states notify nobody', () => {
  assert.equal(alertFor('call_updated', { callId: 'c', status: 'terminated', acceptedAt: 5, isGroup: false }), undefined);
  assert.equal(alertFor('call_updated', { callId: 'c', status: 'timeout', isGroup: true }), undefined);
  assert.equal(alertFor('call_updated', { callId: 'c', status: 'offered', isGroup: false }), undefined);
  assert.equal(alertFor('call_updated', { callId: 'c', status: 'rejected', rejectOutcome: 'rejected_by_owner_device', isGroup: false }), undefined);
  assert.equal(alertFor('call_updated', { callId: 'c', status: 'rejected', rejectOutcome: 'rejected_by_agent', isGroup: false })?.kind, 'calls');
  assert.equal(alertFor('new_message', { id: 'x', text: CUSTOMER_TEXT }), undefined);
  assert.equal(alertFor('state_change', { state: 'connected', updatedAt: 1 }), undefined);
  assert.equal(alertFor('new_draft', 'not an object'), undefined);
});

await test('the same event notifies once', () => {
  const { notify, shown } = notifier();
  notify('new_draft', { id: 'd-1', status: 'pending' });
  notify('new_draft', { id: 'd-1', status: 'pending' });
  assert.equal(shown.length, 1);
});

await test('nothing shows while a kind is off or the browser has not granted permission', () => {
  const off = notifier({ prefs: { ...ALL_ON, drafts: false } });
  off.notify('new_draft', { id: 'd-1', status: 'pending' });
  assert.equal(off.shown.length, 0);
  const notGranted = notifier({ permission: 'default' });
  notGranted.notify('new_draft', { id: 'd-2', status: 'pending' });
  assert.equal(notGranted.shown.length, 0);
});

await test('a burst is capped: five a minute, one summary, then silence until the next minute', () => {
  const { notify, shown, clock } = notifier();
  for (let index = 0; index < 12; index += 1) notify('new_draft', { id: `d-${index}`, status: 'pending' });
  assert.equal(shown.length, NOTIFICATIONS_PER_MINUTE + 1);
  assert.equal(shown.at(-1)?.tag, 'summary');
  clock.now += 60_000;
  notify('new_draft', { id: 'd-next', status: 'pending' });
  assert.equal(shown.at(-1)?.tag, 'draft:d-next');
});

await test('every kind is off until saved, and a saved switch is read back', () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); } };
  assert.deepEqual(readNotificationPrefs(storage), { drafts: false, calls: false, handoffs: false, connection: false });
  saveNotificationPrefs({ drafts: true, calls: false, handoffs: false, connection: true }, storage);
  assert.deepEqual(readNotificationPrefs(storage), { drafts: true, calls: false, handoffs: false, connection: true });
  assert.deepEqual(readNotificationPrefs({ getItem: () => '{broken' }), { drafts: false, calls: false, handoffs: false, connection: false });
  assert.equal(saveNotificationPrefs({ drafts: true, calls: false, handoffs: false, connection: false }, { setItem: () => { throw new DOMException('full', 'QuotaExceededError'); } }), false);
});

await test('blocked device storage reads as all off instead of breaking settings', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError'); } });
  try {
    assert.deepEqual(readNotificationPrefs(), { drafts: false, calls: false, handoffs: false, connection: false });
    assert.equal(saveNotificationPrefs({ drafts: true, calls: false, handoffs: false, connection: false }), false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});

await test('settings show four switches, all off, and say notifications carry no customer data', () => {
  const html = renderToStaticMarkup(React.createElement(LocaleProvider, { initial: 'en' }, React.createElement(DeviceNotificationsSection)));
  assert.match(html, /Notifications on this device/);
  assert.match(html, /never include customer messages or numbers/);
  assert.equal((html.match(/role="switch"/g) ?? []).length, 4);
  assert.doesNotMatch(html, /checked=""/);
});
