import type { Database } from 'bun:sqlite';
import { isRecord } from '../domain/sqlite-values';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  GoogleCalendarProvider, MicrosoftCalendarProvider, type CalendarProvider,
} from './calendar-sync';
import {
  GoogleCalendarWriter, MicrosoftCalendarWriter, type CalendarWriter,
} from './calendar-write';
import {
  OAuthTokenProvider, staticTokenHealth, type CalendarBindingHealth,
} from './oauth-token';
import { validateMicrosoftTenant } from './oauth-acquisition';
import { parsePersonFilter, PERSON_FILTER_OFF, type PersonFilter } from './person-filter';

export type { PersonFilter } from './person-filter';

export type { CalendarBindingHealth } from './oauth-token';

/**
 * Per-provider external calendar binding (#461). The binding stores only the
 * NAME of the environment variable holding the owner's access token — token
 * values are resolved at call time and never persisted, logged, or returned
 * by any route. A missing or empty variable fails closed at read time, which
 * the booking path surfaces as calendar_unverified ("owner confirms").
 *
 * The OAuth remainder keeps the same pattern: the refresh token, client id,
 * and client secret are referenced by env-var name only (all three or none),
 * exchanged in memory by OAuthTokenProvider. `meetingEnabled` opts the
 * binding into Meet/Teams link creation on confirmed bookings, which needs
 * the conferencing scope on the owner's grant.
 */

export type CalendarKind = 'google' | 'microsoft';

export interface CalendarBinding {
  providerId: string;
  kind: CalendarKind;
  calendarId: string;
  tokenEnv: string;
  writeEnabled: boolean;
  meetingEnabled: boolean;
  refreshTokenEnv: string | null;
  clientIdEnv: string | null;
  clientSecretEnv: string | null;
  /** Microsoft tenant segment; always set for Microsoft, null for Google. */
  microsoftTenant: string | null;
  /**
   * Cross-provider person filter (#461 remainder): when enabled, external
   * events block this provider only when they verifiably involve a listed
   * person. Off by default — every event blocks, as before.
   */
  personFilter: PersonFilter;
  updatedAtMs: number;
}

export interface CalendarBindingClient {
  reader: CalendarProvider;
  writer: CalendarWriter;
  health?: () => Promise<CalendarBindingHealth>;
}

export type CalendarFactory = (binding: CalendarBinding) => CalendarBindingClient;

const ID = /^[a-zA-Z0-9:_-]{1,80}$/;
const TOKEN_ENV = /^[A-Z][A-Z0-9_]{2,63}$/;

function envName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && TOKEN_ENV.test(value) ? value : undefined;
}

export function parseCalendarBinding(value: unknown): Omit<CalendarBinding, 'updatedAtMs'> | null {
  if (!isRecord(value)) return null;
  const allowed = new Set(['providerId', 'kind', 'calendarId', 'tokenEnv', 'writeEnabled',
    'meetingEnabled', 'refreshTokenEnv', 'clientIdEnv', 'clientSecretEnv', 'microsoftTenant', 'personFilter']);
  if (!Object.keys(value).every(key => allowed.has(key))) return null;
  const { providerId, kind, calendarId, tokenEnv, writeEnabled, meetingEnabled } = value;
  if (typeof providerId !== 'string' || !ID.test(providerId)) return null;
  if (kind !== 'google' && kind !== 'microsoft') return null;
  if (typeof calendarId !== 'string' || calendarId.length > 254 ||
      (kind === 'google' && calendarId.trim().length === 0)) return null;
  if (typeof tokenEnv !== 'string' || !TOKEN_ENV.test(tokenEnv)) return null;
  if (writeEnabled !== undefined && typeof writeEnabled !== 'boolean') return null;
  if (meetingEnabled !== undefined && typeof meetingEnabled !== 'boolean') return null;
  const refreshTokenEnv = envName(value.refreshTokenEnv);
  const clientIdEnv = envName(value.clientIdEnv);
  const clientSecretEnv = envName(value.clientSecretEnv);
  if (refreshTokenEnv === undefined || clientIdEnv === undefined || clientSecretEnv === undefined) return null;
  // The refresh trio is all-or-none: a partial OAuth config would silently
  // fall back to a stale static token, which is exactly the failure it fixes.
  const trio = [refreshTokenEnv, clientIdEnv, clientSecretEnv].filter(name => name !== null).length;
  if (trio !== 0 && trio !== 3) return null;
  // Tenant picker (#461 remainder): Microsoft endpoints resolve under the
  // picked tenant; a tenant on a Google binding is a config error, refused
  // rather than silently ignored.
  let microsoftTenant: string | null = null;
  if (kind === 'microsoft') {
    microsoftTenant = validateMicrosoftTenant(value.microsoftTenant);
    if (microsoftTenant === null) return null;
  } else if (value.microsoftTenant !== undefined && value.microsoftTenant !== null) {
    return null;
  }
  const personFilter = parsePersonFilter(value.personFilter);
  if (personFilter === null) return null;
  return {
    providerId, kind, calendarId: calendarId.trim(), tokenEnv,
    writeEnabled: writeEnabled ?? true, meetingEnabled: meetingEnabled ?? false,
    refreshTokenEnv, clientIdEnv, clientSecretEnv, microsoftTenant, personFilter,
  };
}

export class CalendarBindings {
  constructor(private readonly db: Database) {
    runMigrations(db, 'agenda.calendar_bindings', [{
      version: 1, name: 'calendar_bindings', up: () => db.exec(`
        CREATE TABLE IF NOT EXISTS agenda_calendar_bindings (
          brand_id TEXT NOT NULL, provider_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('google','microsoft')),
          calendar_id TEXT NOT NULL, token_env TEXT NOT NULL,
          write_enabled INTEGER NOT NULL DEFAULT 1 CHECK(write_enabled IN (0,1)),
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (brand_id, provider_id)
        ) STRICT;
      `),
    }, {
      // #461 remainder: Meet/Teams opt-in + OAuth refresh env-var names.
      version: 2, name: 'meeting_and_oauth_refresh', up: () => db.exec(`
        ALTER TABLE agenda_calendar_bindings ADD COLUMN meeting_enabled INTEGER NOT NULL DEFAULT 0
          CHECK(meeting_enabled IN (0,1));
        ALTER TABLE agenda_calendar_bindings ADD COLUMN refresh_token_env TEXT;
        ALTER TABLE agenda_calendar_bindings ADD COLUMN client_id_env TEXT;
        ALTER TABLE agenda_calendar_bindings ADD COLUMN client_secret_env TEXT;
      `),
    }, {
      // #461 remainder: Microsoft tenant picker (NULL on pre-picker rows reads as common).
      version: 3, name: 'microsoft_tenant', up: () => db.exec(`
        ALTER TABLE agenda_calendar_bindings ADD COLUMN microsoft_tenant TEXT;
      `),
    }, {
      // #461 remainder: cross-provider person filter (JSON; NULL reads as off).
      version: 4, name: 'person_filter', up: () => db.exec(`
        ALTER TABLE agenda_calendar_bindings ADD COLUMN person_filter TEXT;
      `),
    }]);
  }

  save(brandId: string, binding: Omit<CalendarBinding, 'updatedAtMs'>, nowMs: number): CalendarBinding {
    this.db.run(`
      INSERT INTO agenda_calendar_bindings (brand_id,provider_id,kind,calendar_id,token_env,write_enabled,
        meeting_enabled,refresh_token_env,client_id_env,client_secret_env,microsoft_tenant,person_filter,updated_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(brand_id,provider_id) DO UPDATE SET kind=excluded.kind, calendar_id=excluded.calendar_id,
        token_env=excluded.token_env, write_enabled=excluded.write_enabled,
        meeting_enabled=excluded.meeting_enabled, refresh_token_env=excluded.refresh_token_env,
        client_id_env=excluded.client_id_env, client_secret_env=excluded.client_secret_env,
        microsoft_tenant=excluded.microsoft_tenant, person_filter=excluded.person_filter,
        updated_at_ms=excluded.updated_at_ms
    `, [brandId, binding.providerId, binding.kind, binding.calendarId, binding.tokenEnv,
      binding.writeEnabled ? 1 : 0, binding.meetingEnabled ? 1 : 0,
      binding.refreshTokenEnv, binding.clientIdEnv, binding.clientSecretEnv, binding.microsoftTenant,
      JSON.stringify(binding.personFilter), nowMs]);
    return { ...binding, updatedAtMs: nowMs };
  }

  get(brandId: string, providerId: string): CalendarBinding | null {
    const row = this.db.query<{
      providerId: string; kind: string; calendarId: string; tokenEnv: string;
      writeEnabled: number; meetingEnabled: number;
      refreshTokenEnv: string | null; clientIdEnv: string | null; clientSecretEnv: string | null;
      microsoftTenant: string | null; personFilter: string | null;
      updatedAtMs: number;
    }, [string, string]>(`
      SELECT provider_id AS providerId, kind, calendar_id AS calendarId, token_env AS tokenEnv,
        write_enabled AS writeEnabled, meeting_enabled AS meetingEnabled,
        refresh_token_env AS refreshTokenEnv, client_id_env AS clientIdEnv,
        client_secret_env AS clientSecretEnv, microsoft_tenant AS microsoftTenant,
        person_filter AS personFilter,
        updated_at_ms AS updatedAtMs
      FROM agenda_calendar_bindings WHERE brand_id=? AND provider_id=?
    `).get(brandId, providerId);
    if (!row || (row.kind !== 'google' && row.kind !== 'microsoft')) return null;
    // Rows written before the tenant picker carry NULL; they meant `common`.
    const microsoftTenant = row.kind === 'microsoft'
      ? (validateMicrosoftTenant(row.microsoftTenant) ?? 'common') : null;
    // A missing or corrupt stored filter reads as off (every event blocks):
    // the safe direction, never a widened calendar.
    let personFilter: PersonFilter = { ...PERSON_FILTER_OFF, persons: [] };
    if (row.personFilter !== null) {
      try {
        personFilter = parsePersonFilter(JSON.parse(row.personFilter)) ?? personFilter;
      } catch {
        // Keep the off default above.
      }
    }
    const { personFilter: _stored, ...rest } = row;
    return { ...rest, kind: row.kind, microsoftTenant, personFilter, writeEnabled: row.writeEnabled === 1, meetingEnabled: row.meetingEnabled === 1 };
  }

  list(brandId: string): CalendarBinding[] {
    return this.db.query<{ providerId: string }, [string]>(
      'SELECT provider_id AS providerId FROM agenda_calendar_bindings WHERE brand_id=? ORDER BY provider_id'
    ).all(brandId).flatMap(row => {
      const binding = this.get(brandId, row.providerId);
      return binding ? [binding] : [];
    });
  }

  remove(brandId: string, providerId: string): boolean {
    return this.db.run(
      'DELETE FROM agenda_calendar_bindings WHERE brand_id=? AND provider_id=?', [brandId, providerId]
    ).changes === 1;
  }
}

async function calendarFetch(url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  const response = await fetch(url, init);
  return { ok: response.ok, status: response.status, json: () => response.json() as Promise<unknown> };
}

type CalendarFetch = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Production factory: real HTTPS readers/writers, token resolved per call.
 * Bindings with a refresh trio exchange through a memoized OAuthTokenProvider
 * (the cache must outlive per-call factory invocations); static bindings
 * keep the #647 env-token behaviour. A revoked grant throws from
 * getAccessToken, which every caller already treats as unverified.
 */
export function defaultCalendarFactory(
  env: Record<string, string | undefined> = process.env,
  fetchFn: CalendarFetch = calendarFetch,
  now: () => number = Date.now,
): CalendarFactory {
  const oauthProviders = new Map<string, OAuthTokenProvider>();
  return (binding) => {
    let getAccessToken: (signal?: AbortSignal) => Promise<string>;
    let health: () => Promise<CalendarBindingHealth>;
    if (binding.refreshTokenEnv && binding.clientIdEnv && binding.clientSecretEnv) {
      const key = [binding.kind, binding.microsoftTenant ?? '', binding.refreshTokenEnv,
        binding.clientIdEnv, binding.clientSecretEnv].join(':');
      let provider = oauthProviders.get(key);
      if (!provider) {
        provider = new OAuthTokenProvider({
          kind: binding.kind,
          refreshTokenEnv: binding.refreshTokenEnv,
          clientIdEnv: binding.clientIdEnv,
          clientSecretEnv: binding.clientSecretEnv,
          microsoftTenant: binding.microsoftTenant ?? undefined,
          env, fetchFn, now,
        });
        oauthProviders.set(key, provider);
      }
      const oauth = provider;
      getAccessToken = (signal) => oauth.getAccessToken(signal);
      health = () => oauth.health(binding.providerId);
    } else {
      getAccessToken = async () => env[binding.tokenEnv] ?? '';
      health = async () => staticTokenHealth(binding.providerId, binding.kind, binding.tokenEnv, env,
        binding.microsoftTenant);
    }
    if (binding.kind === 'google') {
      const deps = { fetchFn, getAccessToken, calendarId: binding.calendarId, now };
      return { reader: new GoogleCalendarProvider(deps), writer: new GoogleCalendarWriter(deps), health };
    }
    const deps = { fetchFn, getAccessToken, now };
    return { reader: new MicrosoftCalendarProvider(deps), writer: new MicrosoftCalendarWriter(deps), health };
  };
}
