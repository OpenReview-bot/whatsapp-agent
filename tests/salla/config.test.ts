import { describe, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PLAN_BUDGETS_MICRO_USD, DEFAULT_SALLA_API_BASE_URL, SALLA_ENV, SallaConfigError, loadSallaConfig,
} from '../../src/salla/config';
import { checkStartupConfig } from '../../src/startup/startup-config';
import { brandIdForMerchant, parseMerchantId, tenantDirName } from '../../src/salla/tenant-id';

// Dummy credentials are built at run time so no literal secret lives in the repository.
const secret = (label: string) => ['salla', label, randomBytes(12).toString('hex')].join('-');
const keyHex = () => randomBytes(32).toString('hex');

function enabledEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    [SALLA_ENV.enabled]: '1',
    [SALLA_ENV.clientId]: 'client-1234',
    [SALLA_ENV.clientSecret]: secret('client'),
    [SALLA_ENV.webhookSecret]: secret('webhook'),
    [SALLA_ENV.tokenKey]: keyHex(),
    ...overrides,
  };
}

function expectConfigError(env: Record<string, string | undefined>, code: 'missing' | 'malformed', variable: string) {
  let caught: unknown;
  try {
    loadSallaConfig(env);
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof SallaConfigError)) throw new Error('expected a SallaConfigError');
  const error = caught;
  expect(error.code).toBe(code);
  expect(error.variable).toBe(variable);
  // The message names the variable and never echoes a value.
  for (const value of Object.values(env)) if (value && value.length > 8) expect(error.message).not.toContain(value);
}

describe('Salla config (spec 01 §6, §8)', () => {
  it('stays off and needs nothing when SALLA_ENABLED is unset, empty or 0', () => {
    expect(loadSallaConfig({})).toEqual({ enabled: false });
    expect(loadSallaConfig({ [SALLA_ENV.enabled]: '' })).toEqual({ enabled: false });
    expect(loadSallaConfig({ [SALLA_ENV.enabled]: '0', [SALLA_ENV.tokenKey]: 'not-a-key' })).toEqual({ enabled: false });
  });

  it('refuses an unreadable flag instead of guessing', () => {
    expectConfigError({ [SALLA_ENV.enabled]: 'maybe' }, 'malformed', SALLA_ENV.enabled);
  });

  it('loads a complete config with the verified API base and default budget', () => {
    const env = enabledEnv();
    const config = loadSallaConfig(env);
    if (!config.enabled) throw new Error('expected enabled config');
    expect(config.apiBaseUrl).toBe(DEFAULT_SALLA_API_BASE_URL);
    expect(config.planBudgetsMicroUsd).toEqual(DEFAULT_PLAN_BUDGETS_MICRO_USD);
    expect(config.publicBaseUrl).toBeUndefined();
    expect(config.tokenKeyHex).toBe(String(env[SALLA_ENV.tokenKey]).toLowerCase());
    expect(config.sessionSecret).toBeUndefined();
  });

  it('fails closed when the webhook secret is missing', () => {
    expectConfigError(enabledEnv({ [SALLA_ENV.webhookSecret]: undefined }), 'missing', SALLA_ENV.webhookSecret);
  });

  it('fails closed on a token key that is not 64 hex characters', () => {
    expectConfigError(enabledEnv({ [SALLA_ENV.tokenKey]: 'abc123' }), 'malformed', SALLA_ENV.tokenKey);
    expectConfigError(enabledEnv({ [SALLA_ENV.tokenKey]: `${keyHex().slice(0, 63)}z` }), 'malformed', SALLA_ENV.tokenKey);
    expectConfigError(enabledEnv({ [SALLA_ENV.tokenKey]: undefined }), 'missing', SALLA_ENV.tokenKey);
  });

  it('fails closed on the other required settings', () => {
    expectConfigError(enabledEnv({ [SALLA_ENV.clientId]: '' }), 'missing', SALLA_ENV.clientId);
    expectConfigError(enabledEnv({ [SALLA_ENV.clientId]: 'has space' }), 'malformed', SALLA_ENV.clientId);
    expectConfigError(enabledEnv({ [SALLA_ENV.clientSecret]: 'short' }), 'malformed', SALLA_ENV.clientSecret);
  });

  it('accepts only an https API base without credentials, query or fragment', () => {
    for (const bad of ['http://api.salla.dev/admin/v2', 'https://user:pw@api.salla.dev', 'https://api.salla.dev/?x=1', 'not a url']) {
      expectConfigError(enabledEnv({ [SALLA_ENV.apiBaseUrl]: bad }), 'malformed', SALLA_ENV.apiBaseUrl);
    }
    const config = loadSallaConfig(enabledEnv({ [SALLA_ENV.apiBaseUrl]: 'https://api.salla.dev/admin/v2/' }));
    expect(config.enabled && config.apiBaseUrl).toBe('https://api.salla.dev/admin/v2');
  });

  it('overrides plan budgets only with known plans and positive whole micro-USD', () => {
    for (const bad of ['{"starter":0}', '{"starter":1.5}', '{"gold":100}', '[1]', 'lots', '{"growth":"10"}']) {
      expectConfigError(enabledEnv({ [SALLA_ENV.planBudgets]: bad }), 'malformed', SALLA_ENV.planBudgets);
    }
    const config = loadSallaConfig(enabledEnv({ [SALLA_ENV.planBudgets]: '{"starter":4000000}' }));
    expect(config.enabled && config.planBudgetsMicroUsd).toEqual({ ...DEFAULT_PLAN_BUDGETS_MICRO_USD, starter: 4_000_000 });
  });

  it('accepts only an https public origin for launch links', () => {
    for (const bad of ['http://merchant.example', 'https://merchant.example/?a=1', 'not a url']) {
      expectConfigError(enabledEnv({ [SALLA_ENV.publicBaseUrl]: bad }), 'malformed', SALLA_ENV.publicBaseUrl);
    }
    const config = loadSallaConfig(enabledEnv({ [SALLA_ENV.publicBaseUrl]: 'https://merchant.example/' }));
    expect(config.enabled && config.publicBaseUrl).toBe('https://merchant.example');
  });
});

describe('Salla merchant ids (spec 02 §4.2)', () => {
  it('accepts only the canonical decimal id', () => {
    expect(parseMerchantId(123456789)).toBe('123456789');
    expect(parseMerchantId('998877')).toBe('998877');
    for (const bad of ['../1', '1/2', '..', '/', '', '0', '0123', '12a', ' 12', '1'.repeat(21), -4, 0, 1.5, null, {}]) {
      expect(parseMerchantId(bad)).toBeUndefined();
    }
  });

  it('builds brand ids and directory names that cannot leave the tenants folder', () => {
    expect(brandIdForMerchant('998877')).toBe('salla_998877');
    expect(tenantDirName('998877')).toBe('salla_998877');
    expect(() => tenantDirName('../etc')).toThrow('Invalid Salla merchant id');
    expect(() => brandIdForMerchant('1/..')).toThrow('Invalid Salla merchant id');
  });
});

describe('startup config check (spec 01 §8)', () => {
  it('passes with Salla off and stops startup on a broken Salla config', () => {
    expect(() => checkStartupConfig({})).not.toThrow();
    expect(() => checkStartupConfig({ [SALLA_ENV.enabled]: '0' })).not.toThrow();
    expect(() => checkStartupConfig(enabledEnv({ [SALLA_ENV.webhookSecret]: undefined }))).toThrow(SallaConfigError);
    expect(() => checkStartupConfig(enabledEnv())).not.toThrow();
  });

  it('still refuses a PostgreSQL cutover first', () => {
    expect(() => checkStartupConfig({ DATASTORE: 'postgres' })).toThrow('PostgreSQL runtime cutover is not yet available');
  });
});
