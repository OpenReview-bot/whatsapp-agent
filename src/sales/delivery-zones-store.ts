import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { normalizeAreaName, type DeliveryZone } from './delivery-zones';

/**
 * #969: the owner's delivery zones, beside the sales pipeline under their own migration stream.
 * Writes are validated and bounded; a zone is archived, never deleted, so a past quote can still
 * be traced to the row it came from.
 */
export const MAX_ACTIVE_ZONES = 200;
export const MAX_ZONE_NAME = 80;
export const MAX_ZONE_ALIASES = 10;
const MAX_FEE_MINOR = 100_000_000;
const MAX_MINUTES = 7 * 24 * 60;

export interface DeliveryZoneInput {
  name: string;
  aliases?: string[];
  feeMinor: number;
  currency: string;
  freeAboveMinor?: number | null;
  estimatedMinutes?: number | null;
}

export class InvalidDeliveryZoneError extends Error {}

type Row = {
  id: string; brand_id: string; name: string; aliases_json: string; fee_minor: number; currency: string;
  free_above_minor: number | null; estimated_minutes: number | null; archived_at: number | null;
};

function parseAliases(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) throw new Error('Stored delivery zone aliases are not a list');
  return parsed.filter((alias): alias is string => typeof alias === 'string');
}

const mapRow = (row: Row): DeliveryZone & { archived: boolean } => ({
  id: row.id,
  name: row.name,
  aliases: parseAliases(row.aliases_json),
  feeMinor: row.fee_minor,
  currency: row.currency,
  ...(row.free_above_minor !== null ? { freeAboveMinor: row.free_above_minor } : {}),
  ...(row.estimated_minutes !== null ? { estimatedMinutes: row.estimated_minutes } : {}),
  archived: row.archived_at !== null,
});

const isAmount = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** Checks one zone as the owner wrote it and returns it trimmed, or throws what is wrong. */
export function validateDeliveryZone(input: DeliveryZoneInput): Required<Pick<DeliveryZoneInput, 'name' | 'aliases' | 'feeMinor' | 'currency'>> & { freeAboveMinor: number | null; estimatedMinutes: number | null } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > MAX_ZONE_NAME || !normalizeAreaName(name)) throw new InvalidDeliveryZoneError(`name must be 1 to ${MAX_ZONE_NAME} characters with letters or digits`);
  const aliases = [...new Set((input.aliases ?? []).map((alias) => (typeof alias === 'string' ? alias.trim() : '')).filter(Boolean))];
  if (aliases.length > MAX_ZONE_ALIASES || aliases.some((alias) => alias.length > MAX_ZONE_NAME)) {
    throw new InvalidDeliveryZoneError(`up to ${MAX_ZONE_ALIASES} aliases of at most ${MAX_ZONE_NAME} characters`);
  }
  if (!isAmount(input.feeMinor, MAX_FEE_MINOR)) throw new InvalidDeliveryZoneError('feeMinor must be a whole, non-negative amount in minor units');
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) throw new InvalidDeliveryZoneError('currency must be a three-letter ISO code');
  const freeAboveMinor = input.freeAboveMinor ?? null;
  if (freeAboveMinor !== null && !isAmount(freeAboveMinor, MAX_FEE_MINOR)) throw new InvalidDeliveryZoneError('freeAboveMinor must be a whole, non-negative amount in minor units');
  const estimatedMinutes = input.estimatedMinutes ?? null;
  if (estimatedMinutes !== null && (!isAmount(estimatedMinutes, MAX_MINUTES) || estimatedMinutes === 0)) {
    throw new InvalidDeliveryZoneError(`estimatedMinutes must be a whole number from 1 to ${MAX_MINUTES}`);
  }
  return { name, aliases, feeMinor: input.feeMinor, currency, freeAboveMinor, estimatedMinutes };
}

export class DeliveryZonesStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'sales.delivery_zones', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS sales_delivery_zones (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, name TEXT NOT NULL, normalized_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]', fee_minor INTEGER NOT NULL, currency TEXT NOT NULL,
        free_above_minor INTEGER, estimated_minutes INTEGER, archived_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_zones_active_name
        ON sales_delivery_zones(brand_id, normalized_name) WHERE archived_at IS NULL`);
    } }]);
  }

  /** Active zones for quoting; archived ones only when asked. */
  list(brandId: string, options: { includeArchived?: boolean } = {}): Array<DeliveryZone & { archived: boolean }> {
    const where = options.includeArchived ? '' : ' AND archived_at IS NULL';
    return this.db.query<Row, [string]>(`SELECT * FROM sales_delivery_zones WHERE brand_id=?${where} ORDER BY name ASC LIMIT 1000`).all(brandId).map(mapRow);
  }

  /** Adds zones as one batch: every one valid and new, or none written. */
  addMany(brandId: string, inputs: readonly DeliveryZoneInput[], now = Date.now()): DeliveryZone[] {
    const zones = inputs.map(validateDeliveryZone);
    return sqliteTransaction(this.db, 'immediate', () => {
      const active = this.list(brandId);
      if (active.length + zones.length > MAX_ACTIVE_ZONES) throw new InvalidDeliveryZoneError(`a brand can have at most ${MAX_ACTIVE_ZONES} active zones`);
      const taken = new Set(active.flatMap((zone) => [zone.name, ...zone.aliases].map(normalizeAreaName)));
      const added: DeliveryZone[] = [];
      for (const zone of zones) {
        const keys = [zone.name, ...zone.aliases].map(normalizeAreaName);
        const clash = keys.find((key) => taken.has(key));
        if (clash !== undefined) throw new InvalidDeliveryZoneError(`"${zone.name}" uses a name another zone already has`);
        for (const key of keys) taken.add(key);
        const id = `zone_${randomUUID()}`;
        this.db.query(`INSERT INTO sales_delivery_zones (id, brand_id, name, normalized_name, aliases_json, fee_minor, currency,
          free_above_minor, estimated_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, brandId, zone.name, normalizeAreaName(zone.name), JSON.stringify(zone.aliases), zone.feeMinor, zone.currency,
          zone.freeAboveMinor, zone.estimatedMinutes, now, now);
        added.push({ id, name: zone.name, aliases: zone.aliases, feeMinor: zone.feeMinor, currency: zone.currency,
          ...(zone.freeAboveMinor !== null ? { freeAboveMinor: zone.freeAboveMinor } : {}),
          ...(zone.estimatedMinutes !== null ? { estimatedMinutes: zone.estimatedMinutes } : {}) });
      }
      return added;
    });
  }

  /** Archiving takes a zone out of quoting and keeps its row. */
  archive(brandId: string, id: string, now = Date.now()): boolean {
    return this.db.query('UPDATE sales_delivery_zones SET archived_at=?, updated_at=? WHERE brand_id=? AND id=? AND archived_at IS NULL')
      .run(now, now, brandId, id).changes === 1;
  }

  close(): void {
    this.db.close();
  }
}
