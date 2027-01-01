/**
 * Each merchant's own catalog and order stores, inside that merchant's account data directory
 * (`<dataDir>/tenants/salla_<merchantId>/`). The merchant's account process reads the same files,
 * so the catalog the Commercial Claim Gate checks and the orders "وين طلبي؟" answers from are the
 * ones the host keeps in sync. Stores open on first use and close together on shutdown.
 */
import { existsSync, mkdirSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { openDatabase, openReadOnlyDatabase } from '../persistence/sqlite/datastore';
import { SalesCatalogStore } from '../sales/catalog-store';
import { SalesOrdersStore } from '../sales/orders-store';
import { tenantDirName } from './tenant-id';

export const TENANTS_DIR = 'tenants';

export class SallaTenantStores {
  private readonly catalogs = new Map<string, SalesCatalogStore>();
  private readonly orders = new Map<string, SalesOrdersStore>();

  constructor(private readonly dataDir: string) {}

  tenantDataDir(merchantId: string): string {
    return join(this.dataDir, TENANTS_DIR, tenantDirName(merchantId));
  }

  catalogFor(merchantId: string): SalesCatalogStore {
    let store = this.catalogs.get(merchantId);
    if (!store) {
      store = new SalesCatalogStore({ dbPath: dataFilePath('salesCatalog', this.tenantDataDir(merchantId)) });
      this.catalogs.set(merchantId, store);
    }
    return store;
  }

  ordersFor(merchantId: string): SalesOrdersStore {
    let store = this.orders.get(merchantId);
    if (!store) {
      store = new SalesOrdersStore({ dbPath: dataFilePath('salesPipeline', this.tenantDataDir(merchantId)) });
      this.orders.set(merchantId, store);
    }
    return store;
  }

  /**
   * Runs `work` against the merchant's account database and closes it again. The account process
   * keeps the same file open; WAL lets both work on it, and each store migrates only its own tables.
   */
  withMainDatabase<T>(merchantId: string, work: (db: Database) => T): T {
    const dir = this.tenantDataDir(merchantId);
    mkdirSync(dir, { recursive: true });
    const db = openDatabase(dataFilePath('main', dir));
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  /** Reads the merchant's account database without writing to it; `empty` when the account has none yet. */
  readMainDatabase<T>(merchantId: string, work: (db: Database) => T, empty: T): T {
    const path = dataFilePath('main', this.tenantDataDir(merchantId));
    if (!existsSync(path)) return empty;
    const db = openReadOnlyDatabase(path);
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  close(): void {
    for (const store of this.catalogs.values()) store.close();
    for (const store of this.orders.values()) store.close();
    this.catalogs.clear();
    this.orders.clear();
  }
}
