import type { Database } from 'bun:sqlite';
import { isRecord } from '../domain/sqlite-values';
import { runMigrations } from '../persistence/sqlite/migrations';
import {
  GoogleCalendarProvider, MicrosoftCalendarProvider, type CalendarProvider,
} from './calendar-sync';
import {
  GoogleCalendarWriter, MicrosoftCalendarWriter, type CalendarWriter,
} from './calendar-write';

/**
 * Per-provider external calendar binding (#461). The binding stores only the
 * NAME of the environment variable holding the owner's access token — token
 * values are resolved at call time and never persisted, logged, or returned
 * by any route. A missing or empty variable fails closed at read time, which
 * the booking path surfaces as calendar_unverified ("owner confirms").
 */

export type CalendarKind = 'google' | 'microsoft';

export interface CalendarBinding {
  providerId: string;
  kind: CalendarKind;
  calendarId: string;
  tokenEnv: string;
  writeEnabled: boolean;
  updatedAtMs: number;
}

export interface CalendarBindingClient {
  reader: CalendarProvider;
  writer: CalendarWriter;
}

export type CalendarFactory = (binding: CalendarBinding) => CalendarBindingClient;

const ID = /^[a-zA-Z0-9:_-]{1,80}$/;
const TOKEN_ENV = /^[A-Z][A-Z0-9_]{2,63}$/;

export function parseCalendarBinding(value: unknown): Omit<CalendarBinding, 'updatedAtMs'> | null {
  if (!isRecord(value)) return null;
  const allowed = new Set(['providerId', 'kind', 'calendarId', 'tokenEnv', 'writeEnabled']);
  if (!Object.keys(value).every(key => allowed.has(key))) return null;
  const { providerId, kind, calendarId, tokenEnv, writeEnabled } = value;
  if (typeof providerId !== 'string' || !ID.test(providerId)) return null;
  if (kind !== 'google' && kind !== 'microsoft') return null;
  if (typeof calendarId !== 'string' || calendarId.length > 254 ||
      (kind === 'google' && calendarId.trim().length === 0)) return null;
  if (typeof tokenEnv !== 'string' || !TOKEN_ENV.test(tokenEnv)) return null;
  if (writeEnabled !== undefined && typeof writeEnabled !== 'boolean') return null;
  return { providerId, kind, calendarId: calendarId.trim(), tokenEnv, writeEnabled: writeEnabled ?? true };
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
    }]);
  }

  save(brandId: string, binding: Omit<CalendarBinding, 'updatedAtMs'>, nowMs: number): CalendarBinding {
    this.db.run(`
      INSERT INTO agenda_calendar_bindings (brand_id,provider_id,kind,calendar_id,token_env,write_enabled,updated_at_ms)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(brand_id,provider_id) DO UPDATE SET kind=excluded.kind, calendar_id=excluded.calendar_id,
        token_env=excluded.token_env, write_enabled=excluded.write_enabled, updated_at_ms=excluded.updated_at_ms
    `, [brandId, binding.providerId, binding.kind, binding.calendarId, binding.tokenEnv,
      binding.writeEnabled ? 1 : 0, nowMs]);
    return { ...binding, updatedAtMs: nowMs };
  }

  get(brandId: string, providerId: string): CalendarBinding | null {
    const row = this.db.query<{
      providerId: string; kind: string; calendarId: string; tokenEnv: string;
      writeEnabled: number; updatedAtMs: number;
    }, [string, string]>(`
      SELECT provider_id AS providerId, kind, calendar_id AS calendarId, token_env AS tokenEnv,
        write_enabled AS writeEnabled, updated_at_ms AS updatedAtMs
      FROM agenda_calendar_bindings WHERE brand_id=? AND provider_id=?
    `).get(brandId, providerId);
    if (!row || (row.kind !== 'google' && row.kind !== 'microsoft')) return null;
    return { ...row, kind: row.kind, writeEnabled: row.writeEnabled === 1 };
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

/** Production factory: real HTTPS readers/writers, token resolved per call. */
export function defaultCalendarFactory(env: Record<string, string | undefined> = process.env): CalendarFactory {
  return (binding) => {
    const getAccessToken = async () => env[binding.tokenEnv] ?? '';
    const fetchFn = calendarFetch;
    if (binding.kind === 'google') {
      const deps = { fetchFn, getAccessToken, calendarId: binding.calendarId };
      return { reader: new GoogleCalendarProvider(deps), writer: new GoogleCalendarWriter(deps) };
    }
    const deps = { fetchFn, getAccessToken };
    return { reader: new MicrosoftCalendarProvider(deps), writer: new MicrosoftCalendarWriter(deps) };
  };
}
