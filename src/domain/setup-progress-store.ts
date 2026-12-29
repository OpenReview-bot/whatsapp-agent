import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { SETUP_STEPS, type SetupProgress, type SetupStepId } from './setup-state';

const isStep = (value: string): value is SetupStepId => SETUP_STEPS.some((step) => step === value);

/** #927: which setup steps the owner skipped, and whether the wizard was closed, so setup can resume. */
export class SetupProgressStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'onboarding.setup_progress', [{ version: 1, name: 'baseline', up: (db) => {
      db.run('CREATE TABLE IF NOT EXISTS setup_progress (brand_id TEXT NOT NULL, item TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (brand_id, item))');
    } }]);
  }

  read(brandId: string): SetupProgress {
    const items = this.db.query<{ item: string }, [string]>('SELECT item FROM setup_progress WHERE brand_id=?').all(brandId).map((row) => row.item);
    return { skipped: new Set(items.filter(isStep)), dismissed: items.includes('dismissed') };
  }

  skip(brandId: string, step: SetupStepId, now = Date.now()): void {
    this.db.query('INSERT OR REPLACE INTO setup_progress (brand_id, item, updated_at) VALUES (?, ?, ?)').run(brandId, step, now);
  }

  /** Brings a skipped step back into the wizard. */
  resume(brandId: string, step: SetupStepId): void {
    this.db.query('DELETE FROM setup_progress WHERE brand_id=? AND item=?').run(brandId, step);
  }

  setDismissed(brandId: string, dismissed: boolean, now = Date.now()): void {
    if (dismissed) this.db.query("INSERT OR REPLACE INTO setup_progress (brand_id, item, updated_at) VALUES (?, 'dismissed', ?)").run(brandId, now);
    else this.db.query("DELETE FROM setup_progress WHERE brand_id=? AND item='dismissed'").run(brandId);
  }

  close(): void {
    this.db.close();
  }
}
