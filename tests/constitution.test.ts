import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_CONSTITUTION,
  MAX_CONSTITUTION_LINE_CHARS,
  MAX_CONSTITUTION_LINES,
  formatConstitution,
  isConstitution,
  normalizeConstitution
} from '../src/domain/constitution';
import { isPersonaPatch } from '../src/domain/assistant-settings';

// #321: the core is the small always-on part of the rules, and it is capped so it cannot grow with use.

describe('core constitution (#321)', () => {
  it('ships a default core within the cap', () => {
    expect(DEFAULT_CONSTITUTION.length).toBeLessThanOrEqual(MAX_CONSTITUTION_LINES);
    expect(DEFAULT_CONSTITUTION.length).toBeGreaterThan(0);
    expect(DEFAULT_CONSTITUTION.every((line) => line.length <= MAX_CONSTITUTION_LINE_CHARS)).toBe(true);
  });

  it('keeps the fixed never-claim-human line in the default core', () => {
    expect(DEFAULT_CONSTITUTION.some((line) => line.includes('إنسان'))).toBe(true);
  });

  it('accepts up to seven short lines and rejects more', () => {
    const seven = Array.from({ length: MAX_CONSTITUTION_LINES }, (_, index) => `line ${index}`);
    expect(isConstitution(seven)).toBe(true);
    expect(isConstitution([...seven, 'one too many'])).toBe(false);
    expect(isConstitution([])).toBe(true);
    expect(isConstitution('not a list')).toBe(false);
    expect(isConstitution([''])).toBe(false);
    expect(isConstitution(['   '])).toBe(false);
    expect(isConstitution(['x'.repeat(MAX_CONSTITUTION_LINE_CHARS + 1)])).toBe(false);
  });

  it('falls back to the defaults when the owner has not written a core', () => {
    expect(normalizeConstitution(undefined)).toEqual([...DEFAULT_CONSTITUTION]);
    expect(normalizeConstitution(null)).toEqual([...DEFAULT_CONSTITUTION]);
  });

  it('trims, drops blanks and duplicates, and keeps the owner’s order', () => {
    expect(normalizeConstitution(['  first  ', '', '   ', 'second', 'first'])).toEqual(['first', 'second']);
  });

  it('caps a stored value that predates the limit', () => {
    const stored = Array.from({ length: MAX_CONSTITUTION_LINES + 3 }, (_, index) => `line ${index}`);
    const normalized = normalizeConstitution(stored);
    expect(normalized).toHaveLength(MAX_CONSTITUTION_LINES);
    expect(normalized[0]).toBe('line 0');
  });

  it('lets an owner empty the core deliberately', () => {
    expect(normalizeConstitution([])).toEqual([]);
    expect(formatConstitution([])).toBe('');
  });

  it('formats the core as a list the prompt can carry', () => {
    const block = formatConstitution(['first line', 'second line']);
    expect(block).toContain('Core Constitution');
    expect(block.indexOf('- first line')).toBeGreaterThan(-1);
    expect(block.indexOf('- second line')).toBeGreaterThan(block.indexOf('- first line'));
  });
});

describe('constitution in the settings validator (#321)', () => {
  it('accepts a constitution patch within the cap', () => {
    expect(isPersonaPatch({ constitution: ['first', 'second'] })).toBe(true);
  });

  it('rejects a constitution that is too long or malformed', () => {
    expect(isPersonaPatch({ constitution: Array.from({ length: MAX_CONSTITUTION_LINES + 1 }, () => 'line') })).toBe(false);
    expect(isPersonaPatch({ constitution: ['x'.repeat(MAX_CONSTITUTION_LINE_CHARS + 1)] })).toBe(false);
    expect(isPersonaPatch({ constitution: 'not a list' })).toBe(false);
    expect(isPersonaPatch({ constitution: [42] })).toBe(false);
  });
});
