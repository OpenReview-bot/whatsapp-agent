import { describe, expect, test } from 'bun:test';
import {
  buildMetaInteractiveMessage,
  interactiveChoices,
  parseInteractiveTextReply,
  parseMetaInteractiveTap,
  renderInteractiveFallbackText,
  renderInteractiveSummary,
  resolveInteractiveTap,
  validateInteractivePayload,
  INTERACTIVE_PROMPT_TTL_MS,
  type InteractivePayload
} from '../src/domain/interactive-message';

const row = (n: number) => ({ id: `r${n}`, title: `R${n}` });

const buttons: InteractivePayload = {
  kind: 'buttons',
  body: 'Confirm your order?',
  buttons: [
    { id: 'confirm', title: 'Confirm' },
    { id: 'cancel', title: 'Cancel' }
  ]
};

const list: InteractivePayload = {
  kind: 'list',
  body: 'Pick a slot',
  header: 'Slots',
  footer: 'Times are Cairo time',
  buttonLabel: 'Choose',
  sections: [
    { title: 'Morning', rows: [{ id: 'slot_9', title: '09:00', description: 'First slot' }] },
    { title: 'Evening', rows: [{ id: 'slot_18', title: '18:00' }] }
  ]
};

function errorsOf(input: unknown): string[] {
  const result = validateInteractivePayload(input);
  return result.ok ? [] : result.errors.map((e) => `${e.field}: ${e.message}`);
}

describe('#418 interactive payload validation', () => {
  test('accepts valid button and list payloads and trims fields', () => {
    const b = validateInteractivePayload({ kind: 'buttons', body: '  Hi? ', buttons: [{ id: ' yes ', title: ' Yes ' }] });
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.value).toEqual({ kind: 'buttons', body: 'Hi?', buttons: [{ id: 'yes', title: 'Yes' }] });
    expect(validateInteractivePayload(list).ok).toBe(true);
    expect(validateInteractivePayload({ kind: 'list', body: 'Pick', buttonLabel: 'Go', sections: [{ rows: [{ id: 'a', title: 'A' }] }] }).ok).toBe(true);
  });

  test('rejects non-objects, unknown kinds and unknown fields with field errors', () => {
    expect(errorsOf(null).join(' ')).toMatch(/payload/);
    expect(errorsOf({ kind: 'carousel', body: 'x' }).join(' ')).toMatch(/kind/);
    expect(errorsOf({ ...buttons, buttonz: [] }).join(' ')).toMatch(/buttonz/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 'A', extra: 1 }] }).join(' ')).toMatch(/extra/);
  });

  test('enforces Meta caps for body, header, footer and buttons', () => {
    expect(errorsOf({ kind: 'buttons', body: '', buttons: [{ id: 'a', title: 'A' }] }).join(' ')).toMatch(/body/);
    expect(errorsOf({ kind: 'buttons', body: 'x'.repeat(1025), buttons: [{ id: 'a', title: 'A' }] }).join(' ')).toMatch(/1024/);
    expect(errorsOf({ ...buttons, header: 'h'.repeat(61) }).join(' ')).toMatch(/header/);
    expect(errorsOf({ ...buttons, footer: 'f'.repeat(61) }).join(' ')).toMatch(/footer/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [] }).join(' ')).toMatch(/buttons/);
    expect(errorsOf({
      kind: 'buttons', body: 'x',
      buttons: [1, 2, 3, 4].map((n) => ({ id: `b${n}`, title: `B${n}` }))
    }).join(' ')).toMatch(/3/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [{ id: 'a', title: 't'.repeat(21) }] }).join(' ')).toMatch(/20/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [{ id: '', title: 'A' }] }).join(' ')).toMatch(/id/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [{ id: 'i'.repeat(257), title: 'A' }] }).join(' ')).toMatch(/256/);
    expect(errorsOf({ kind: 'buttons', body: 'x', buttons: [{ id: 'a\nb', title: 'A' }] }).join(' ')).toMatch(/id/);
  });

  test('rejects duplicate button ids and titles', () => {
    expect(errorsOf({
      kind: 'buttons', body: 'x',
      buttons: [{ id: 'a', title: 'One' }, { id: 'a', title: 'Two' }]
    }).join(' ')).toMatch(/duplicate/i);
    expect(errorsOf({
      kind: 'buttons', body: 'x',
      buttons: [{ id: 'a', title: 'Same' }, { id: 'b', title: 'same' }]
    }).join(' ')).toMatch(/duplicate/i);
  });

  test('enforces Meta caps for lists', () => {
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: '', sections: [{ rows: [row(1)] }] }).join(' ')).toMatch(/buttonLabel/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'b'.repeat(21), sections: [{ rows: [row(1)] }] }).join(' ')).toMatch(/20/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [] }).join(' ')).toMatch(/sections/);
    expect(errorsOf({
      kind: 'list', body: 'x', buttonLabel: 'Go',
      sections: Array.from({ length: 11 }, (_, i) => ({ title: `S${i}`, rows: [row(i)] }))
    }).join(' ')).toMatch(/10/);
    expect(errorsOf({
      kind: 'list', body: 'x', buttonLabel: 'Go',
      sections: [{ rows: Array.from({ length: 11 }, (_, i) => row(i)) }]
    }).join(' ')).toMatch(/10/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [{ rows: [] }] }).join(' ')).toMatch(/rows/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [{ title: 't'.repeat(25), rows: [row(1)] }] }).join(' ')).toMatch(/24/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [{ rows: [{ id: 'a', title: 't'.repeat(25) }] }] }).join(' ')).toMatch(/24/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [{ rows: [{ id: 'a', title: 'A', description: 'd'.repeat(73) }] }] }).join(' ')).toMatch(/72/);
    expect(errorsOf({ kind: 'list', body: 'x', buttonLabel: 'Go', sections: [{ rows: [{ id: 'i'.repeat(201), title: 'A' }] }] }).join(' ')).toMatch(/200/);
    expect(errorsOf({
      kind: 'list', body: 'x', buttonLabel: 'Go',
      sections: [{ rows: [row(1)] }, { rows: [row(2)] }]
    }).join(' ')).toMatch(/title/);
    expect(errorsOf({
      kind: 'list', body: 'x', buttonLabel: 'Go',
      sections: [{ title: 'A', rows: [{ id: 'x', title: 'One' }] }, { title: 'B', rows: [{ id: 'x', title: 'Two' }] }]
    }).join(' ')).toMatch(/duplicate/i);
  });
});

describe('#418 interactive rendering and text fallback parsing', () => {
  test('summary lists every choice; fallback numbers them with a reply instruction', () => {
    const summary = renderInteractiveSummary(list);
    expect(summary).toContain('Pick a slot');
    expect(summary).toContain('09:00');
    expect(summary).toContain('First slot');
    expect(summary).toContain('18:00');
    const fallback = renderInteractiveFallbackText(buttons);
    expect(fallback).toContain('Confirm your order?');
    expect(fallback).toContain('1. Confirm');
    expect(fallback).toContain('2. Cancel');
    expect(fallback.toLowerCase()).toContain('reply');
  });

  test('parses numeric, Arabic-Indic numeric, title and id replies deterministically', () => {
    expect(parseInteractiveTextReply('1', buttons)?.id).toBe('confirm');
    expect(parseInteractiveTextReply(' 2. ', buttons)?.id).toBe('cancel');
    expect(parseInteractiveTextReply('٢', buttons)?.id).toBe('cancel');
    expect(parseInteractiveTextReply('confirm', buttons)?.id).toBe('confirm');
    expect(parseInteractiveTextReply('CANCEL', buttons)?.id).toBe('cancel');
    expect(parseInteractiveTextReply('slot_18', list)?.id).toBe('slot_18');
    expect(parseInteractiveTextReply('18:00', list)?.id).toBe('slot_18');
  });

  test('rejects out-of-range and unrelated text replies', () => {
    expect(parseInteractiveTextReply('0', buttons)).toBeNull();
    expect(parseInteractiveTextReply('3', buttons)).toBeNull();
    expect(parseInteractiveTextReply('maybe later', buttons)).toBeNull();
    expect(parseInteractiveTextReply('', buttons)).toBeNull();
    expect(parseInteractiveTextReply('1 or 2', buttons)).toBeNull();
  });

  test('choices flatten buttons and list rows in display order', () => {
    expect(interactiveChoices(list).map((c) => c.id)).toEqual(['slot_9', 'slot_18']);
    expect(interactiveChoices(list)[0]?.sectionTitle).toBe('Morning');
  });
});

describe('#418 Meta interactive message builder', () => {
  test('builds the exact Meta button payload', () => {
    expect(buildMetaInteractiveMessage('201112223333', { ...buttons, header: 'Order', footer: 'Tap one' })).toEqual({
      messaging_product: 'whatsapp',
      to: '201112223333',
      type: 'interactive',
      interactive: {
        type: 'button',
        header: { type: 'text', text: 'Order' },
        body: { text: 'Confirm your order?' },
        footer: { text: 'Tap one' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'confirm', title: 'Confirm' } },
            { type: 'reply', reply: { id: 'cancel', title: 'Cancel' } }
          ]
        }
      }
    });
  });

  test('builds the exact Meta list payload and omits an absent section title', () => {
    const built = buildMetaInteractiveMessage('201112223333', {
      kind: 'list', body: 'Pick', buttonLabel: 'Choose', sections: [{ rows: [{ id: 'a', title: 'A' }] }]
    });
    expect(built).toEqual({
      messaging_product: 'whatsapp',
      to: '201112223333',
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: 'Pick' },
        action: { button: 'Choose', sections: [{ rows: [{ id: 'a', title: 'A' }] }] }
      }
    });
    const withSections: unknown = buildMetaInteractiveMessage('201112223333', list);
    expect(withSections).toMatchObject({ interactive: { action: { sections: [
      { title: 'Morning', rows: [{ id: 'slot_9', title: '09:00', description: 'First slot' }] },
      { title: 'Evening', rows: [{ id: 'slot_18', title: '18:00' }] }
    ] } } });
  });
});

describe('#418 Meta tap parsing', () => {
  test('parses button_reply and list_reply payloads', () => {
    expect(parseMetaInteractiveTap({
      type: 'interactive',
      interactive: { type: 'button_reply', button_reply: { id: 'confirm', title: 'Confirm' } }
    })).toEqual({ tapKind: 'button_reply', selectedId: 'confirm', selectedTitle: 'Confirm' });
    expect(parseMetaInteractiveTap({
      type: 'interactive',
      interactive: { type: 'list_reply', list_reply: { id: 'slot_9', title: '09:00', description: 'First slot' } }
    })).toEqual({ tapKind: 'list_reply', selectedId: 'slot_9', selectedTitle: '09:00', selectedDescription: 'First slot' });
  });

  test('parses template quick-reply button payloads as taps', () => {
    expect(parseMetaInteractiveTap({ type: 'button', button: { payload: 'YES_ORDER', text: 'Yes' } }))
      .toEqual({ tapKind: 'template_button', selectedId: 'YES_ORDER', selectedTitle: 'Yes' });
  });

  test('returns null for malformed or non-interactive messages', () => {
    expect(parseMetaInteractiveTap({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { title: 'X' } } })).toBeNull();
    expect(parseMetaInteractiveTap({ type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: {} } })).toBeNull();
    expect(parseMetaInteractiveTap({ type: 'text', text: { body: 'hi' } })).toBeNull();
    expect(parseMetaInteractiveTap(null)).toBeNull();
  });
});

describe('#418 tap resolution against the originating prompt', () => {
  const prompt = { intentId: 'intent-1', nativeMessageId: 'wamid.P1', payload: buttons, sentAtMs: 1_000, isLatest: true };
  const tap = { tapKind: 'button_reply' as const, selectedId: 'confirm', selectedTitle: 'Confirm (edited)' };

  test('a tap on the latest prompt matches with the canonical choice title', () => {
    const selection = resolveInteractiveTap({ tap, prompt, contextMessageId: 'wamid.P1', nowMs: 2_000 });
    expect(selection).toEqual({
      status: 'matched', tapKind: 'button_reply', selectedId: 'confirm', selectedTitle: 'Confirm',
      promptMessageId: 'wamid.P1', promptIntentId: 'intent-1'
    });
  });

  test('a tap without context cannot match the latest prompt', () => {
    expect(resolveInteractiveTap({ tap, prompt, nowMs: 2_000 }).status).toBe('no_prompt');
  });

  test('unknown selection ids never match', () => {
    const selection = resolveInteractiveTap({
      tap: { ...tap, selectedId: 'refund_everything' }, prompt, contextMessageId: 'wamid.P1', nowMs: 2_000
    });
    expect(selection.status).toBe('unknown_selection');
    expect(selection.selectedId).toBe('refund_everything');
  });

  test('taps on a superseded prompt are stale, not matched', () => {
    expect(resolveInteractiveTap({ tap, prompt: { ...prompt, isLatest: false }, contextMessageId: 'wamid.P1', nowMs: 2_000 }).status)
      .toBe('stale_prompt');
  });

  test('taps after the prompt TTL expire instead of matching', () => {
    expect(resolveInteractiveTap({ tap, prompt, contextMessageId: 'wamid.P1', nowMs: 1_000 + INTERACTIVE_PROMPT_TTL_MS + 1 }).status)
      .toBe('expired_prompt');
    expect(resolveInteractiveTap({ tap, prompt, contextMessageId: 'wamid.P1', nowMs: 1_000 + INTERACTIVE_PROMPT_TTL_MS }).status)
      .toBe('expired_prompt');
  });

  test('taps with no known prompt are recorded as no_prompt', () => {
    const selection = resolveInteractiveTap({ tap, prompt: null, contextMessageId: 'wamid.OTHER', nowMs: 2_000 });
    expect(selection.status).toBe('no_prompt');
    expect(selection.promptMessageId).toBe('wamid.OTHER');
  });
});

describe('native selection trust boundaries', () => {
  const tap = { tapKind: 'button_reply' as const, selectedId: 'confirm', selectedTitle: 'Echo' };
  const prompt = { intentId: 'intent-1', nativeMessageId: 'wamid.P1', payload: buttons, sentAtMs: 1_000, isLatest: true };
  test('rejects the wrong provider prompt and wrong reply type', () => {
    expect(resolveInteractiveTap({ tap, prompt, contextMessageId: 'wamid.Other', nowMs: 2_000 }).status).toBe('no_prompt');
    expect(resolveInteractiveTap({ tap: { ...tap, tapKind: 'list_reply' }, prompt, contextMessageId: 'wamid.P1', nowMs: 2_000 }).status).toBe('unknown_selection');
  });
  test('rejects invalid and future acceptance timestamps', () => {
    for (const sentAtMs of [0, NaN, Infinity, 2_001]) {
      expect(resolveInteractiveTap({ tap, prompt: { ...prompt, sentAtMs }, contextMessageId: 'wamid.P1', nowMs: 2_000 }).status).toBe('expired_prompt');
    }
  });
  test('never truncates or trims a provider selection into an offered ID', () => {
    for (const id of ['x'.repeat(257), ' confirm', 'confirm ', 'co\tfirm']) {
      expect(parseMetaInteractiveTap({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'Title' } } })).toBeNull();
    }
  });
});
