import { expect, test } from 'bun:test';
import { canComposeInteractive, draftInteractivePayload, interactiveReceiptStatus } from '../src/lib/interactive-composer';

test('fails closed without explicit owner capability or for non-direct recipients', () => {
  const id = '201000001234@s.whatsapp.net';
  expect(canComposeInteractive(id, false, undefined)).toBe(false);
  expect(canComposeInteractive(id, false, true)).toBe(true);
  expect(canComposeInteractive(id, true, true)).toBe(false);
  expect(canComposeInteractive('201000001234@lid', false, true)).toBe(false);
  expect(canComposeInteractive(undefined, false, true)).toBe(false);
});

test('canonical validation supports RTL choices, enforces transport limits, and gives unique stable IDs', () => {
  const buttons = draftInteractivePayload('buttons', 'اختر اللون', ['', 'أزرق', 'أخضر'], '');
  expect(buttons).toEqual({
    ok: true,
    value: { kind: 'buttons', body: 'اختر اللون', buttons: [{ id: 'choice_2', title: 'أزرق' }, { id: 'choice_3', title: 'أخضر' }] }
  });
  expect(draftInteractivePayload('buttons', 'Choose', ['Blue', 'blue'], '').ok).toBe(false);
  expect(draftInteractivePayload('buttons', 'Choose', ['One', 'Two', 'Three', 'Four'], '').ok).toBe(false);
  expect(draftInteractivePayload('list', 'اختر الموعد', ['9 صباحًا', '3 مساءً'], '').ok).toBe(false);
  expect(draftInteractivePayload('list', 'اختر الموعد', ['9 صباحًا', '3 مساءً'], 'المواعيد')).toMatchObject({
    ok: true, value: { kind: 'list', buttonLabel: 'المواعيد', sections: [{ rows: [{ id: 'choice_1' }, { id: 'choice_2' }] }] }
  });
});

test('only accepted states clear the draft; pending states must not trigger another attempt', () => {
  expect(interactiveReceiptStatus('accepted')).toBe('sent');
  expect(interactiveReceiptStatus('delivered')).toBe('sent');
  expect(interactiveReceiptStatus('failed')).toBe('rejected');
  expect(interactiveReceiptStatus('superseded')).toBe('rejected');
  for (const state of ['queued', 'attempting', 'uncertain', 'future_state']) {
    expect(interactiveReceiptStatus(state)).toBe('pending');
  }
});
