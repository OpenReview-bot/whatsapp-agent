import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { parseSignupMessage } = await vite.ssrLoadModule('/src/meta-embedded-signup-sdk.ts');
const panel = await vite.ssrLoadModule('/src/components/MetaEmbeddedSignupPanel.tsx');

// #901: placeholder IDs only; no real Meta app exists for this project yet.
const finish = JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '300000000000003', phone_number_id: '400000000000004' } });
const render = (props, language = 'en') =>
  renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(panel.EmbeddedSignupView, props)));
const noop = () => {};

await test('popup messages: IDs from a facebook.com window, coexistence flagged', () => {
  assert.deepEqual(parseSignupMessage('https://www.facebook.com', finish), {
    kind: 'finish', wabaId: '300000000000003', phoneNumberId: '400000000000004', coexistence: false,
  });
  const coexistence = finish.replace('"FINISH"', '"FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING"');
  assert.equal(parseSignupMessage('https://web.facebook.com', coexistence)?.coexistence, true);
});

await test('popup messages: other origins, look-alikes, plain http and other types are ignored', () => {
  for (const origin of ['https://evil.example', 'https://notfacebook.com', 'https://facebook.com.evil.example', 'http://www.facebook.com']) {
    assert.equal(parseSignupMessage(origin, finish), undefined, origin);
  }
  assert.equal(parseSignupMessage('https://www.facebook.com', JSON.stringify({ type: 'OTHER' })), undefined);
  assert.equal(parseSignupMessage('https://www.facebook.com', 'not json'), undefined);
});

await test('popup messages: cancel with its step, error, finish without IDs', () => {
  const cancel = JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'CANCEL', data: { current_step: 'PHONE_NUMBER_SETUP' } });
  assert.deepEqual(parseSignupMessage('https://www.facebook.com', cancel), { kind: 'cancel', step: 'PHONE_NUMBER_SETUP' });
  assert.deepEqual(parseSignupMessage('https://www.facebook.com', { type: 'WA_EMBEDDED_SIGNUP', event: 'ERROR', data: {} }), { kind: 'error' });
  const empty = JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: {} });
  assert.equal(parseSignupMessage('https://www.facebook.com', empty)?.kind, 'error');
});

await test('panel: off renders nothing, incomplete names the missing settings', () => {
  assert.equal(render({ status: { state: 'off', connection: null }, busy: false, onConnect: noop, onRegister: noop }), '');
  const incomplete = render({ status: { state: 'incomplete', missing: ['META_APP_ID'], connection: null }, busy: false, onConnect: noop, onRegister: noop });
  assert.match(incomplete, /META_APP_ID/);
  assert.doesNotMatch(incomplete, /<button/);
});

await test('panel: ready offers the button; a connected number shows, and a PIN form when it needs one', () => {
  const ready = { state: 'ready', appId: '100000000000001', configId: '200000000000002', graphVersion: 'v21.0', connection: null };
  assert.match(render({ status: ready, busy: false, onConnect: noop, onRegister: noop }), /Connect a number with Meta/);
  const connection = { wabaId: '300000000000003', phoneNumberId: '400000000000004', displayPhoneNumber: '+20 100 000 0000', coexistence: false, registration: 'needs_pin', connectedAt: 1 };
  const pin = render({ status: { ...ready, connection }, busy: false, onConnect: noop, onRegister: noop });
  assert.match(pin, /\+20 100 000 0000/);
  assert.match(pin, /inputmode="numeric"/i);
  const ar = render({ status: { ...ready, connection: { ...connection, registration: 'registered' } }, busy: false, onConnect: noop, onRegister: noop }, 'ar');
  assert.doesNotMatch(ar, /inputmode="numeric"/i);
  assert.match(ar, /\+20 100 000 0000/);
});
