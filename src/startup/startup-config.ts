/**
 * Settings checked before the runtime opens any store, so a bad configuration stops startup with a
 * typed error instead of half-starting.
 *
 * - A partial PostgreSQL cutover fails in `resolveRuntimeDatastore`.
 * - The Salla SaaS integration (docs/salla) is one env read while off; with `SALLA_ENABLED=1` a
 *   missing or malformed setting throws `SallaConfigError` naming the variable.
 */
import { resolveRuntimeDatastore } from '../persistence/postgres/runtime-selection';
import { loadSallaConfig } from '../salla/config';

export function checkStartupConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  resolveRuntimeDatastore({ DATASTORE: env.DATASTORE, DATABASE_URL: env.DATABASE_URL });
  loadSallaConfig(env);
}
