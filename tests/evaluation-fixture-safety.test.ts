import { describe, expect, test } from 'bun:test';
import { assertSafeFixtureContent } from '../src/evaluation-lab/evaluation-fixtures';

// A real randomUUID() whose digit groups match the card-number pattern.
const CARD_LIKE_UUID = '35319537-1891-4957-b17a-634a77c3381c';

describe('evaluation fixture safety screen', () => {
  test('a record id that looks like a card number is not treated as a credential', () => {
    expect(() => assertSafeFixtureContent({ snapshot_id: `prompt-version-${CARD_LIKE_UUID}` })).not.toThrow();
    expect(() => assertSafeFixtureContent({ prompt_versions: { platform: CARD_LIKE_UUID } })).not.toThrow();
  });

  test('a card number in fixture text is still refused, next to an id too', () => {
    expect(() => assertSafeFixtureContent({ text: 'my card is 4111 1111 1111 1111' })).toThrow('Sensitive fixture content');
    expect(() => assertSafeFixtureContent({ text: `${CARD_LIKE_UUID} 4111-1111-1111-1111` })).toThrow('Sensitive fixture content');
  });

  test('an api key in fixture text is still refused', () => {
    expect(() => assertSafeFixtureContent([`sk-${'a'.repeat(32)}`])).toThrow('Sensitive fixture content');
  });
});
