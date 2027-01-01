/**
 * Salla SaaS control plane settings (docs/salla/01-salla-architecture-and-master-spec.md §6).
 *
 * Off by default: with `SALLA_ENABLED` unset or `0` nothing here is required and nothing in
 * `src/salla/` is started, so a single-tenant install behaves exactly as before. With the flag on,
 * every required setting is checked at boot and the first missing or malformed one throws a typed
 * `SallaConfigError` naming the variable, never its value.
 *
 * The API base defaults to Salla's Merchant API v2 host (verified against docs.salla.dev on
 * 2027-01-01; the spec draft's `https://salla.dev` is the developer portal, not the API).
 */

export const SALLA_ENV = {
  enabled: 'SALLA_ENABLED',
  clientId: 'SALLA_CLIENT_ID',
  clientSecret: 'SALLA_CLIENT_SECRET',
  webhookSecret: 'SALLA_WEBHOOK_SECRET',
  tokenKey: 'SALLA_TOKEN_ENCRYPTION_KEY',
  apiBaseUrl: 'SALLA_API_BASE_URL',
  defaultPlanBudget: 'SALLA_DEFAULT_PLAN_BUDGET_MICRO_USD',
  sessionSecret: 'SALLA_SESSION_SECRET',
} as const;

export const DEFAULT_SALLA_API_BASE_URL = 'https://api.salla.dev/admin/v2';
export const DEFAULT_PLAN_BUDGET_MICRO_USD = 5_000_000;

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 512;
const MAX_BUDGET_MICRO_USD = 1_000_000_000_000;

export type SallaConfigErrorCode = 'missing' | 'malformed';

export class SallaConfigError extends Error {
  constructor(readonly code: SallaConfigErrorCode, readonly variable: string) {
    super(code === 'missing'
      ? `${variable} is required when SALLA_ENABLED=1`
      : `${variable} is malformed; see .env.example for the expected format`);
    this.name = 'SallaConfigError';
  }
}

export interface SallaEnabledConfig {
  enabled: true;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  /** The 32-byte AES-256-GCM key, as 64 lowercase hex characters. */
  tokenKeyHex: string;
  apiBaseUrl: string;
  defaultPlanBudgetMicroUsd: number;
  /** Signs merchant session cookies; absent means a subkey is derived from the token key. */
  sessionSecret?: string;
}

export type SallaConfig = { enabled: false } | SallaEnabledConfig;

type Env = Readonly<Record<string, string | undefined>>;

/** `1`, `true`, `yes` or `on` turn the integration on; `0`, empty or unset keep it off. */
export function sallaFlagOn(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || ['0', 'false', 'no', 'off'].includes(value)) return false;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  throw new SallaConfigError('malformed', SALLA_ENV.enabled);
}

function read(env: Env, name: string): string {
  return env[name]?.trim() ?? '';
}

function requireSecret(env: Env, name: string): string {
  const value = read(env, name);
  if (!value) throw new SallaConfigError('missing', name);
  if (value.length < MIN_SECRET_LENGTH || value.length > MAX_SECRET_LENGTH || /\s/.test(value)) {
    throw new SallaConfigError('malformed', name);
  }
  return value;
}

function requireClientId(env: Env): string {
  const value = read(env, SALLA_ENV.clientId);
  if (!value) throw new SallaConfigError('missing', SALLA_ENV.clientId);
  if (value.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(value)) throw new SallaConfigError('malformed', SALLA_ENV.clientId);
  return value;
}

function requireTokenKey(env: Env): string {
  const value = read(env, SALLA_ENV.tokenKey);
  if (!value) throw new SallaConfigError('missing', SALLA_ENV.tokenKey);
  if (!HEX_KEY.test(value)) throw new SallaConfigError('malformed', SALLA_ENV.tokenKey);
  return value.toLowerCase();
}

function readApiBaseUrl(env: Env): string {
  const value = read(env, SALLA_ENV.apiBaseUrl) || DEFAULT_SALLA_API_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SallaConfigError('malformed', SALLA_ENV.apiBaseUrl);
  }
  // Tokens travel to this host: plain http, credentials in the URL, a query or a fragment are refused.
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SallaConfigError('malformed', SALLA_ENV.apiBaseUrl);
  }
  return url.toString().replace(/\/+$/, '');
}

function readBudget(env: Env): number {
  const value = read(env, SALLA_ENV.defaultPlanBudget);
  if (!value) return DEFAULT_PLAN_BUDGET_MICRO_USD;
  if (!/^\d{1,13}$/.test(value)) throw new SallaConfigError('malformed', SALLA_ENV.defaultPlanBudget);
  const budget = Number(value);
  if (budget <= 0 || budget > MAX_BUDGET_MICRO_USD) throw new SallaConfigError('malformed', SALLA_ENV.defaultPlanBudget);
  return budget;
}

function readSessionSecret(env: Env): string | undefined {
  if (!read(env, SALLA_ENV.sessionSecret)) return undefined;
  return requireSecret(env, SALLA_ENV.sessionSecret);
}

/** Reads the Salla settings; throws `SallaConfigError` when the flag is on and a setting is unusable. */
export function loadSallaConfig(env: Env = process.env): SallaConfig {
  if (!sallaFlagOn(env[SALLA_ENV.enabled])) return { enabled: false };
  return {
    enabled: true,
    clientId: requireClientId(env),
    clientSecret: requireSecret(env, SALLA_ENV.clientSecret),
    webhookSecret: requireSecret(env, SALLA_ENV.webhookSecret),
    tokenKeyHex: requireTokenKey(env),
    apiBaseUrl: readApiBaseUrl(env),
    defaultPlanBudgetMicroUsd: readBudget(env),
    sessionSecret: readSessionSecret(env),
  };
}
