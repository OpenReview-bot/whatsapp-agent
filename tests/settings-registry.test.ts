import { describe, expect, it } from 'bun:test';
import {
  checkBusinessWrite,
  createSettingsRegistry,
  resolveSetting,
  type NumberSetting,
} from '../src/domain/settings-registry';

const delay: NumberSetting = {
  key: 'replies.delaySeconds', group: 'replies', type: 'number', integer: true, min: 0, max: 60, default: 5,
  label: { ar: 'تأخير الرد', en: 'Reply delay' },
};
const registry = createSettingsRegistry([delay]);
const guardrail = (key: string) => () => createSettingsRegistry([{ ...delay, key }]);

describe('settings registry (#928)', () => {
  it('resolves default, then install, then business, with bounds enforced on every layer', () => {
    expect(resolveSetting(delay, {})).toMatchObject({ value: 5, source: 'default', locked: false });
    expect(resolveSetting(delay, { install: { [delay.key]: { value: 10 } } })).toMatchObject({ value: 10, source: 'install' });
    expect(resolveSetting(delay, { install: { [delay.key]: { value: 10 } }, business: { [delay.key]: { value: 20 } } }))
      .toMatchObject({ value: 20, source: 'business' });
    const broken = resolveSetting(delay, { install: { [delay.key]: { value: 99 } }, business: { [delay.key]: { value: 2.5 } } });
    expect(broken).toMatchObject({ value: 5, source: 'default', rejected: ['install', 'business'] });
  });

  it('keeps a locked install value over the owner, and refuses the owner write', () => {
    const layers = { install: { [delay.key]: { value: 3, locked: true } }, business: { [delay.key]: { value: 30 } } };
    expect(resolveSetting(delay, layers)).toMatchObject({ value: 3, source: 'install', locked: true });
    expect(checkBusinessWrite(registry, layers, delay.key, 30)).toMatchObject({ ok: false, reason: 'locked' });
  });

  it('does not let an invalid locked install value freeze the setting', () => {
    const layers = { install: { [delay.key]: { value: 'fast', locked: true } }, business: { [delay.key]: { value: 7 } } };
    expect(resolveSetting(delay, layers)).toMatchObject({ value: 7, source: 'business', locked: false, rejected: ['install'] });
  });

  it('checks owner writes against the declared bounds and known keys', () => {
    expect(checkBusinessWrite(registry, {}, delay.key, 12)).toEqual({ ok: true, value: 12 });
    expect(checkBusinessWrite(registry, {}, delay.key, 61)).toMatchObject({ ok: false, reason: 'invalid' });
    expect(checkBusinessWrite(registry, {}, 'replies.unknown', 1)).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('refuses to declare a guardrail, a duplicate key, or a default outside its own bounds', () => {
    expect(guardrail('sends.sendLedgerPerMinute')).toThrow(/guardrail/);
    expect(guardrail('sends.rateLimitPerChat')).toThrow(/guardrail/);
    expect(guardrail('policy.failClosed')).toThrow(/guardrail/);
    expect(guardrail('tools.actorGate')).toThrow(/guardrail/);
    expect(guardrail('sends.maxSendsPerHour')).toThrow(/guardrail/);
    expect(() => createSettingsRegistry([delay, delay])).toThrow(/twice/);
    expect(() => createSettingsRegistry([{ ...delay, default: 61 }])).toThrow(/default/);
    // Whole words only: "factor" and "urban" are not "actor" and "ban".
    expect(() => createSettingsRegistry([{ ...delay, key: 'pricing.urbanFactor' }])).not.toThrow();
  });

});
