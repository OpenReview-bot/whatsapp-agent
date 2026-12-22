import { expect, test } from 'bun:test';
import {
  canComposeLocationContact,
  draftContactPayload,
  draftLocationPayload,
  locationContactReceiptStatus,
} from '../src/lib/location-contact-composer';

test('fails closed without the explicit owner capability', () => {
  expect(canComposeLocationContact(undefined)).toBe(false);
  expect(canComposeLocationContact(false)).toBe(false);
  expect(canComposeLocationContact(true)).toBe(true);
});

test('drafts validate through the shared domain bounds', () => {
  expect(draftLocationPayload('30.0444', '31.2357', 'Shop', 'Cairo')).toEqual({
    ok: true,
    value: { latitude: 30.0444, longitude: 31.2357, name: 'Shop', address: 'Cairo' },
  });
  expect(draftLocationPayload('91', '31.2357', '', '').ok).toBe(false);
  expect(draftLocationPayload('', '31.2357', '', '').ok).toBe(false);
  expect(draftLocationPayload('abc', '31.2357', '', '').ok).toBe(false);
  expect(draftLocationPayload('30', '31', '', '')).toEqual({
    ok: true, value: { latitude: 30, longitude: 31 },
  });
});

test('contact drafts normalize phones and drop blank rows', () => {
  const draft = draftContactPayload('Shop', 'Acme', ['0100 123 4567', ''], 'hi@acme.example');
  expect(draft.ok).toBe(true);
  if (draft.ok) {
    expect(draft.value.phones).toEqual([{ phone: '+201001234567', waId: '201001234567' }]);
    expect(draft.value.emails).toEqual(['hi@acme.example']);
  }
  expect(draftContactPayload('Shop', '', ['nope'], '').ok).toBe(false);
  expect(draftContactPayload('', '', ['+201001234567'], '').ok).toBe(false);
});

test('only accepted states clear the draft; pending states must not trigger another attempt', () => {
  expect(locationContactReceiptStatus('accepted')).toBe('sent');
  expect(locationContactReceiptStatus('read')).toBe('sent');
  expect(locationContactReceiptStatus('failed')).toBe('rejected');
  expect(locationContactReceiptStatus('superseded')).toBe('rejected');
  for (const state of ['queued', 'attempting', 'uncertain', 'future_state']) {
    expect(locationContactReceiptStatus(state)).toBe('pending');
  }
});
