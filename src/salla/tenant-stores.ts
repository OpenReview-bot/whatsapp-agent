/**
 * Each merchant's own catalog and order stores, inside that merchant's account data directory
 * (`<dataDir>/tenants/salla_<merchantId>/`). The merchant's account process reads the same files,
 * so the catalog the Commercial Claim Gate checks and the orders "وين طلبي؟" answers from are the
 * ones the host keeps in sync. Stores open on first use and close together on shutdown.
 */
import { join } from 'node:path';
import { dataFilePath } from '../persistence/sqlite/data-files';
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

  close(): void {
    for (const store of this.catalogs.values()) store.close();
    for (const store of this.orders.values()) store.close();
    this.catalogs.clear();
    this.orders.clear();
  }
}
