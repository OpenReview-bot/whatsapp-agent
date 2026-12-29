import { describe, expect, it } from 'bun:test';
import { DEFAULT_SLA_SETTINGS, validateSlaSettingsPatch } from '../src/domain/conversation-sla';
import { GUARDRAIL_KEY_PATTERNS, checkBusinessWrite, keyWords } from '../src/domain/settings-registry';
import { SETTINGS_REGISTRY } from '../src/domain/settings-registry-catalog';

const SLA_DEFAULTS: Record<string, unknown> = { ...DEFAULT_SLA_SETTINGS };

describe('shipped settings registry (#928)', () => {
  it('declares no guardrail in the shipped registry', () => {
    for (const definition of SETTINGS_REGISTRY.definitions) {
      expect(GUARDRAIL_KEY_PATTERNS.some((pattern) => pattern.test(keyWords(definition.key)))).toBe(false);
    }
  });

  it('declares the SLA group with the defaults and bounds the SLA store uses today', () => {
    const sla = SETTINGS_REGISTRY.group('sla');
    expect(sla.length).toBeGreaterThan(0);
    for (const definition of sla) {
      const name = definition.key.slice('sla.'.length);
      expect(SLA_DEFAULTS[name]).toBe(definition.default);
      const samples = definition.type === 'number'
        ? [definition.min, definition.max, definition.min - 1, definition.max + 1, definition.min + 0.5]
        : [true, false, 'yes'];
      for (const sample of samples) {
        const registryOk = checkBusinessWrite(SETTINGS_REGISTRY, {}, definition.key, sample).ok;
        expect(registryOk).toBe(validateSlaSettingsPatch({ [name]: sample }).ok);
      }
    }
  });
});
