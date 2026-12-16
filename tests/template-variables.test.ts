import { describe, expect, test } from 'bun:test';
import {
  TemplateVariableError,
  isTemplateVariableBinding,
  isTemplateVariableValues,
  isTemplateVariableValuesByChatId,
  resolveTemplateBodyParameters,
  templateBodyVariableCount,
  validateTemplateVariableCount,
  type TemplateVariableBinding,
} from '../src/domain/template-variables';

const CONTACT = { name: 'Ahmed Ali', phoneNumber: '201001112233', stage: 'customer', chatId: '201001112233@s.whatsapp.net' };

describe('Issue #417 slice 1: template body variable counting', () => {
  test('counts contiguous positional variables', () => {
    expect(templateBodyVariableCount('Hi {{1}}, order {{2}} total {{3}}')).toBe(3);
    expect(templateBodyVariableCount('{{2}} then {{1}} then {{2}} again')).toBe(2);
    expect(templateBodyVariableCount('No variables here')).toBe(0);
    expect(templateBodyVariableCount('Spaced {{ 1 }} placeholder')).toBe(1);
  });

  test('names the missing index when the body skips a variable', () => {
    expect(() => templateBodyVariableCount('Hi {{1}}, total {{3}}')).toThrow(/\{\{2\}\}/);
  });

  test('rejects non-positional and out-of-range placeholders by name', () => {
    expect(() => templateBodyVariableCount('Hi {{name}}')).toThrow(/\{\{name\}\}/);
    expect(() => templateBodyVariableCount('Hi {{0}}')).toThrow(/\{\{0\}\}/);
    expect(() => templateBodyVariableCount('Hi {{17}}')).toThrow(/\{\{17\}\}/);
  });

  test('validates binding count against the known body', () => {
    const two: TemplateVariableBinding[] = [
      { source: 'contact', field: 'first_name' },
      { source: 'explicit', name: 'order_id' },
    ];
    expect(() => validateTemplateVariableCount('Hi {{1}}, order {{2}}', two)).not.toThrow();
    expect(() => validateTemplateVariableCount('Hi {{1}}, order {{2}} total {{3}}', two)).toThrow(/\{\{3\}\}/);
    expect(() => validateTemplateVariableCount('Hi {{1}}', two)).toThrow(/\{\{2\}\}/);
    expect(() => validateTemplateVariableCount('Hi {{1}}', undefined)).toThrow(/\{\{1\}\}/);
    expect(() => validateTemplateVariableCount(undefined, two)).not.toThrow();
    expect(() => validateTemplateVariableCount('Static body', [])).not.toThrow();
  });
});

describe('Issue #417 slice 1: ordered variable resolution', () => {
  test('binds contact fields and explicit values in binding order', () => {
    const parameters = resolveTemplateBodyParameters({
      templateBody: 'Hi {{1}}, order {{2}} total {{3}} EGP',
      bindings: [
        { source: 'contact', field: 'first_name' },
        { source: 'explicit', name: 'order_id' },
        { source: 'explicit', name: 'amount' },
      ],
      contact: CONTACT,
      explicitValues: { order_id: 'A-100', amount: '250' },
    });
    expect(parameters).toEqual(['Ahmed', 'A-100', '250']);
  });

  test('resolves every contact field, with phone falling back to the chat id', () => {
    const bindings: TemplateVariableBinding[] = [
      { source: 'contact', field: 'name' },
      { source: 'contact', field: 'phone' },
      { source: 'contact', field: 'stage' },
      { source: 'contact', field: 'chat_id' },
    ];
    expect(resolveTemplateBodyParameters({ bindings, contact: CONTACT })).toEqual([
      'Ahmed Ali', '201001112233', 'customer', '201001112233@s.whatsapp.net',
    ]);
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'contact', field: 'phone' }],
      contact: { chatId: '201007778899@s.whatsapp.net' },
    })).toEqual(['201007778899']);
  });

  test('fails with the missing explicit variable named by index and name', () => {
    let error: unknown;
    try {
      resolveTemplateBodyParameters({
        bindings: [
          { source: 'contact', field: 'first_name' },
          { source: 'explicit', name: 'order_id' },
        ],
        contact: CONTACT,
        explicitValues: {},
      });
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof TemplateVariableError)) throw new Error('Expected a TemplateVariableError');
    expect(error.message).toContain('{{2}}');
    expect(error.message).toContain('order_id');
    expect(error.variableIndex).toBe(2);
    expect(error.variableName).toBe('order_id');
  });

  test('fails with the missing contact field named, treating Unknown as missing', () => {
    expect(() => resolveTemplateBodyParameters({
      bindings: [{ source: 'contact', field: 'name' }],
      contact: { name: 'Unknown' },
    })).toThrow(/\{\{1\}\} \(name\)/);
    expect(() => resolveTemplateBodyParameters({
      bindings: [{ source: 'contact', field: 'stage' }],
      contact: {},
    })).toThrow(/\{\{1\}\} \(stage\)/);
    expect(() => resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'amount' }],
      contact: CONTACT,
      explicitValues: { amount: '   ' },
    })).toThrow(/\{\{1\}\} \(amount\)/);
  });

  test('collapses whitespace Meta would reject and fails overlong values by name', () => {
    expect(resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'note' }],
      contact: CONTACT,
      explicitValues: { note: 'line one\nline\ttwo' },
    })).toEqual(['line one line two']);
    expect(() => resolveTemplateBodyParameters({
      bindings: [{ source: 'explicit', name: 'note' }],
      contact: CONTACT,
      explicitValues: { note: 'x'.repeat(1025) },
    })).toThrow(/\{\{1\}\} \(note\)/);
  });

  test('rejects a malformed binding by position instead of sending', () => {
    const binding: TemplateVariableBinding = { source: 'contact', field: 'name' };
    (binding as { field: string }).field = 'shoe_size';
    expect(() => resolveTemplateBodyParameters({
      bindings: [binding],
      contact: CONTACT,
    })).toThrow(/\{\{1\}\}/);
  });
});

describe('Issue #417 slice 1: template variable guards', () => {
  test('accepts only well-formed bindings and value maps', () => {
    expect(isTemplateVariableBinding({ source: 'contact', field: 'phone' })).toBe(true);
    expect(isTemplateVariableBinding({ source: 'explicit', name: 'order_id' })).toBe(true);
    expect(isTemplateVariableBinding({ source: 'contact', field: 'shoe_size' })).toBe(false);
    expect(isTemplateVariableBinding({ source: 'explicit', name: 'Order ID' })).toBe(false);
    expect(isTemplateVariableBinding({ source: 'literal', value: 'x' })).toBe(false);
    expect(isTemplateVariableBinding(null)).toBe(false);
    expect(isTemplateVariableValues({ amount: '250' })).toBe(true);
    expect(isTemplateVariableValues({ amount: 250 })).toBe(false);
    expect(isTemplateVariableValuesByChatId({ '201001112233@s.whatsapp.net': { amount: '250' } })).toBe(true);
    expect(isTemplateVariableValuesByChatId({ '201001112233@s.whatsapp.net': { amount: 250 } })).toBe(false);
  });

  test('ignores inherited Object.prototype keys like constructor and reports missing variable', () => {
    expect(() =>
      resolveTemplateBodyParameters({
        bindings: [{ source: 'explicit', name: 'constructor' }],
        contact: { name: 'Ahmed' },
        explicitValues: {},
      })
    ).toThrow(TemplateVariableError);
    expect(() =>
      resolveTemplateBodyParameters({
        bindings: [{ source: 'explicit', name: 'constructor' }],
        contact: { name: 'Ahmed' },
        explicitValues: {},
      })
    ).toThrow(/\{\{1\}\} \(constructor\)/);
  });
});
