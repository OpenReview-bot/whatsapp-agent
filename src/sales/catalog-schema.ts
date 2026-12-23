import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, migrateOwnedDatabase } from '../persistence/sqlite/migrations';

/**
 * Schema and migrations of the sales catalog database (split out of catalog-store.ts for #270).
 * CatalogStore runs migrateCatalogSchema once when it opens.
 */
export function migrateCatalogSchema(database: Database): void {
  migrateOwnedDatabase(database, 'sales.catalog', [
    { version: 1, name: 'baseline', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS sales_catalog (
          brand_id TEXT NOT NULL,
          sku TEXT NOT NULL,
          name TEXT NOT NULL,
          category TEXT NOT NULL,
          price_cents INTEGER NOT NULL,
          currency TEXT NOT NULL,
          stock_count INTEGER NOT NULL,
          benefits_json TEXT NOT NULL,
          anchor_price_cents INTEGER,
          bundle_with_json TEXT,
          objection_hooks_json TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (brand_id, sku)
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_sales_catalog_brand ON sales_catalog(brand_id, active)');
    } },
    // #464: external sync identity, product photos, presentations, feed sources and sync runs.
    { version: 2, name: 'catalog-feed-sync', up: (db) => {
      addColumnIfMissing(db, 'sales_catalog', 'external_id', 'external_id TEXT');
      addColumnIfMissing(db, 'sales_catalog', 'image_urls_json', 'image_urls_json TEXT');
      addColumnIfMissing(db, 'sales_catalog', 'source', "source TEXT NOT NULL DEFAULT 'manual'");
      addColumnIfMissing(db, 'sales_catalog', 'feed_source_id', 'feed_source_id TEXT');
      addColumnIfMissing(db, 'sales_catalog', 'synced_at', 'synced_at INTEGER');
      addColumnIfMissing(db, 'sales_catalog', 'presentation_text', 'presentation_text TEXT');
      db.run('CREATE INDEX IF NOT EXISTS idx_sales_catalog_external ON sales_catalog(brand_id, source, external_id)');
      db.run(`
        CREATE TABLE IF NOT EXISTS catalog_feed_sources (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          name TEXT NOT NULL,
          url TEXT,
          format TEXT NOT NULL DEFAULT 'auto',
          mapping_json TEXT NOT NULL DEFAULT '{}',
          currency TEXT NOT NULL DEFAULT 'EGP',
          price_swing_threshold_pct INTEGER NOT NULL DEFAULT 30,
          sync_interval_minutes INTEGER NOT NULL DEFAULT 360,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_sync_at INTEGER,
          last_sync_status TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_catalog_feed_sources_brand ON catalog_feed_sources(brand_id, enabled)');
      db.run(`
        CREATE TABLE IF NOT EXISTS catalog_sync_runs (
          id TEXT PRIMARY KEY,
          brand_id TEXT NOT NULL,
          source_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          status TEXT NOT NULL,
          dry_run INTEGER NOT NULL DEFAULT 1,
          summary_json TEXT NOT NULL DEFAULT '{}',
          held_swings_json TEXT NOT NULL DEFAULT '[]',
          error TEXT
        )
      `);
      db.run('CREATE INDEX IF NOT EXISTS idx_catalog_sync_runs_source ON catalog_sync_runs(brand_id, source_id, started_at DESC)');
    } },
    // #464 dashboard: persist bounded rejection reasons so sync health can name failed items.
    { version: 3, name: 'sync-run-rejections', up: (db) => {
      addColumnIfMissing(db, 'catalog_sync_runs', 'rejections_json', "rejections_json TEXT NOT NULL DEFAULT '[]'");
    } },
  ]);
}


