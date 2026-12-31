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
const { alertFor, createAlertBudget, createOwnerNotifier, opaqueId, readNotificationPrefs, saveNotificationPrefs, NOTIFICATIONS_PER_MINUTE } = await vite.ssrLoadModule('/src/pwa/notifications.ts');
const { alertOptions, deviceBudgetCell, displayPathFrom, openAlertTarget, readDisplayRecord, rememberDisplay } = await vite.ssrLoadModule('/src/pwa/notifications-browser.ts');
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { DeviceNotificationsSection } = await vite.ssrLoadModule('/src/components/DeviceNotificationsSection.tsx');

const ALL_ON = { drafts: true, calls: true, handoffs: true, connection: true };
const CUSTOMER_TEXT = 'عايز أعرف سعر الباقة، رقمي 01012345678';

function memoryCell() {
  let value;
  return { read: () => value, write: (next) => { value = next; } };
}

function notifier({ prefs = ALL_ON, permission = 'granted', clock = { now: 1_000 }, cell = memoryCell(), showWorks = () => true, exclusive } = {}) {
  const shown = [];
  const { notify, targetFor } = createOwnerNotifier({
    permission: () => permission,
    show: async (title, tag) => {
      if (!showWorks()) return false;
      shown.push({ title, tag });
      return true;
    },
    prefs: () => prefs,
    language: () => 'en',
    now: () => clock.now,
    budget: createAlertBudget(cell),
    exclusive,
  });
  return { notify, targetFor, shown, clock };
}

await test('a draft, a missed call, a stand-down and a disconnect each become one alert, without customer data', async () => {
  const { notify, shown } = notifier();
  await notify('new_draft', { id: 'd-1', chatId: '201012345678@s.whatsapp.net', text: CUSTOMER_TEXT, status: 'pending' });
  await notify('call_updated', { callId: 'c-1', chatId: '201012345678@s.whatsapp.net', status: 'timeout', isGroup: false });
  await notify('automation_standdown', { chatId: '201012345678@s.whatsapp.net', messageId: 'm-1', reason: CUSTOMER_TEXT });
  await notify('state_change', { state: 'disconnected', updatedAt: 5 });
  assert.deepEqual(shown.map((item) => item.tag), [`draft:${opaqueId('d-1')}`, 'call:c-1', 'standdown:m-1', 'state:disconnected:5']);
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

await test('the same event notifies once', async () => {
  const { notify, shown } = notifier();
  await notify('new_draft', { id: 'd-1', status: 'pending' });
  await notify('new_draft', { id: 'd-1', status: 'pending' });
  assert.equal(shown.length, 1);
});

await test('nothing shows while a kind is off or the browser has not granted permission', async () => {
  const off = notifier({ prefs: { ...ALL_ON, drafts: false } });
  await off.notify('new_draft', { id: 'd-1', status: 'pending' });
  assert.equal(off.shown.length, 0);
  const notGranted = notifier({ permission: 'default' });
  await notGranted.notify('new_draft', { id: 'd-2', status: 'pending' });
  assert.equal(notGranted.shown.length, 0);
});

await test('a burst is capped: five a minute, one summary, then silence until the next minute', async () => {
  const { notify, shown, clock } = notifier();
  for (let index = 0; index < 12; index += 1) await notify('new_draft', { id: `d-${index}`, status: 'pending' });
  assert.equal(shown.length, NOTIFICATIONS_PER_MINUTE + 1);
  assert.equal(shown.at(-1)?.tag, 'summary');
  clock.now += 60_000;
  await notify('new_draft', { id: 'd-next', status: 'pending' });
  assert.equal(shown.at(-1)?.tag, `draft:${opaqueId('d-next')}`);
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

await test('two cockpit windows share one per-minute allowance', async () => {
  const cell = memoryCell();
  const clock = { now: 1_000 };
  const first = notifier({ cell, clock });
  const second = notifier({ cell, clock });
  for (let index = 0; index < 3; index += 1) await first.notify('new_draft', { id: `a-${index}`, status: 'pending' });
  clock.now += 30_000;
  for (let index = 0; index < 5; index += 1) await second.notify('new_draft', { id: `b-${index}`, status: 'pending' });
  assert.equal(first.shown.length + second.shown.length, NOTIFICATIONS_PER_MINUTE + 1);
  assert.equal(second.shown.at(-1)?.tag, 'summary');
});

await test('an alert the device could not show is not counted, and shows once the device can', async () => {
  let works = false;
  const { notify, shown } = notifier({ showWorks: () => works });
  assert.equal(await notify('new_draft', { id: 'd-1', status: 'pending' }), 'failed');
  works = true;
  assert.equal(await notify('new_draft', { id: 'd-1', status: 'pending' }), 'shown');
  assert.equal(shown.length, 1);
});

await test('a click opens the conversation or the connection page, which the alert itself never carries', async () => {
  const { notify, targetFor, shown } = notifier();
  await notify('automation_standdown', { chatId: '201012345678@s.whatsapp.net', messageId: 'm-9' });
  await notify('state_change', { state: 'failed', updatedAt: 7 });
  const opened = [];
  const navigation = { openChat: (chatId) => opened.push(`chat ${chatId}`), openPath: (path) => opened.push(`path ${path}`) };
  for (const item of shown) openAlertTarget(targetFor(item.tag), navigation);
  openAlertTarget(targetFor('summary'), navigation);
  assert.deepEqual(opened, ['chat 201012345678@s.whatsapp.net', 'path /status']);
  assert.doesNotMatch(JSON.stringify(shown), /201012345678/);
});

await test('the same event reaching two cockpit windows is shown once and counted once', async () => {
  const cell = memoryCell();
  const first = notifier({ cell });
  const second = notifier({ cell });
  assert.equal(await first.notify('new_draft', { id: 'd-1', status: 'pending' }), 'shown');
  assert.equal(await second.notify('new_draft', { id: 'd-1', status: 'pending' }), 'skipped');
  assert.equal(cell.read().count, 1);
  // The second window still knows where a click on that alert leads.
  assert.deepEqual(second.targetFor(`draft:${opaqueId('d-1')}`), first.targetFor(`draft:${opaqueId('d-1')}`));
});

await test('windows take turns on the shared count, so a burst across them stays within the cap', async () => {
  const cell = memoryCell();
  let tail = Promise.resolve();
  let inside = 0;
  let overlapped = false;
  // One lock for the device, as the Web Locks API gives every window of the origin.
  const exclusive = (work) => {
    const run = tail.then(async () => {
      inside += 1;
      if (inside > 1) overlapped = true;
      try { return await work(); } finally { inside -= 1; }
    });
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const windows = [notifier({ cell, exclusive }), notifier({ cell, exclusive })];
  await Promise.all(Array.from({ length: 8 }, (_, index) => windows[index % 2].notify('new_draft', { id: `x-${index}`, status: 'pending' })));
  assert.equal(overlapped, false);
  assert.equal(windows[0].shown.length + windows[1].shown.length, NOTIFICATIONS_PER_MINUTE + 1);
});

await test('nothing the device stores with an alert names the chat or the customer', async () => {
  const { notify, shown } = notifier();
  await notify('automation_standdown', { chatId: '201012345678@s.whatsapp.net', messageId: 'm-7' });
  await notify('new_draft', { id: 'd-9', status: 'pending', chatId: '201012345678@s.whatsapp.net', text: CUSTOMER_TEXT });
  for (const item of shown) assert.doesNotMatch(JSON.stringify({ title: item.title, options: alertOptions(item.tag) }), /201012345678|01012345678|سعر/);
});

await test('a prompt-injection hand-off and a reply-cap hold alert as conversations that need the owner', async () => {
  const chatId = '201012345678@s.whatsapp.net';
  const handoffsOnly = notifier({ prefs: { drafts: false, calls: false, handoffs: true, connection: false } });
  assert.equal(await handoffsOnly.notify('security_alert', { chatId, messageId: 'm-3', detected: true }), 'shown');
  assert.equal(await handoffsOnly.notify('new_draft', { id: `reply_cap_${chatId}_m-4`, chatId, status: 'pending', hold: { kind: 'reply_cap' } }), 'shown');
  assert.equal(await handoffsOnly.notify('new_draft', { id: 'd-plain', chatId, status: 'pending' }), 'skipped');
  assert.deepEqual(handoffsOnly.shown.map((item) => item.title), ['A conversation needs you to answer it yourself', 'A conversation needs you to answer it yourself']);
  // A draft-only owner still hears about the held reply, which waits in drafts.
  const draftsOnly = notifier({ prefs: { drafts: true, calls: false, handoffs: false, connection: false } });
  assert.equal(await draftsOnly.notify('new_draft', { id: `reply_cap_${chatId}_m-4`, chatId, status: 'pending', hold: { kind: 'reply_cap' } }), 'shown');
  // The reply-cap draft id embeds the chat, so its tag is only a digest.
  assert.doesNotMatch(JSON.stringify([...handoffsOnly.shown, ...draftsOnly.shown]), /201012345678/);
});

await test('an alert queued behind another window is dropped if the owner turned its kind off meanwhile', async () => {
  const prefs = { ...ALL_ON };
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const exclusive = async (work) => { await gate; return work(); };
  const pending = notifier({ prefs, exclusive }).notify('new_draft', { id: 'd-late', status: 'pending' });
  prefs.drafts = false;
  release();
  assert.equal(await pending, 'skipped');
});

await test('a display path that failed here is not counted on, so settings keep the switches off', () => {
  const base = { supported: true, secure: true };
  assert.equal(displayPathFrom({ ...base, hasWorker: true, record: {} }), 'worker');
  assert.equal(displayPathFrom({ ...base, hasWorker: false, record: {} }), 'page');
  assert.equal(displayPathFrom({ ...base, hasWorker: false, record: { page: false } }), 'none');
  // The worker refused and the page constructor threw: nothing can show.
  assert.equal(displayPathFrom({ ...base, hasWorker: true, record: { worker: false, page: false } }), 'none');
  assert.equal(displayPathFrom({ ...base, hasWorker: true, record: { worker: false } }), 'page');
  assert.equal(displayPathFrom({ ...base, secure: false, hasWorker: true, record: {} }), 'none');
});

await test('once the shared count cannot be saved, the window keeps counting in memory instead of rereading a stale one', () => {
  const stored = new Map([['wa.cockpit.notifications.budget.v1', JSON.stringify({ start: 1_000, count: 1, ids: [] })]]);
  const original = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
  try {
    const budget = createAlertBudget(deviceBudgetCell());
    const slots = Array.from({ length: 7 }, (_, index) => budget.take(2_000, `e-${index}`));
    assert.deepEqual(slots, ['show', 'show', 'show', 'show', 'summary', 'skip', 'skip']);
  } finally {
    globalThis.localStorage = original;
  }
});

await test('display outcomes that cannot be saved stay in memory, so settings stop counting on failed paths', () => {
  const stored = new Map([['wa.cockpit.notifications.display.v1', JSON.stringify({ worker: true, page: true })]]);
  const original = globalThis.localStorage;
  globalThis.localStorage = { getItem: (key) => stored.get(key) ?? null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} };
  try {
    rememberDisplay('worker', false);
    rememberDisplay('page', false);
    const record = readDisplayRecord();
    assert.deepEqual(record, { worker: false, page: false });
    assert.equal(displayPathFrom({ supported: true, secure: true, hasWorker: true, record }), 'none');
  } finally {
    globalThis.localStorage = original;
  }
});
