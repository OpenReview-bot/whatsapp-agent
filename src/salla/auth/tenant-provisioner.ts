/**
 * One Fable account per Salla merchant (docs/salla/01 §5.1 step 4).
 *
 * Each merchant gets a `meta-cloud` account in the account registry (#217) with brand
 * `salla_<merchantId>` and its own data directory `<tenantsRoot>/salla_<merchantId>/`, so the
 * process-per-account isolation (#505) covers Salla tenants too. Provisioning is idempotent: a
 * merchant that already has a live account keeps it, and one whose account was suspended on
 * uninstall is resumed on re-authorization.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountRegistry } from '../../accounts/account-registry';
import { DATA_DIRECTORIES } from '../../persistence/sqlite/data-files';
import { brandIdForMerchant, tenantDirName } from '../tenant-id';

export const SALLA_ACTOR = 'salla';

export interface ProvisionedTenant {
  accountId: string;
  brandId: string;
  dataDir: string;
}

export interface SallaTenantProvisioner {
  ensureAccount(merchantId: string, now: number): ProvisionedTenant;
  /** Stops the merchant's account process from attaching; used on uninstall. */
  suspendAccount(accountId: string, now: number): void;
}

export class SallaProvisioningError extends Error {
  constructor(readonly refusal: string) {
    super(`Salla tenant account could not be provisioned (${refusal})`);
    this.name = 'SallaProvisioningError';
  }
}

export function createRegistryProvisioner(deps: { registry: AccountRegistry; tenantsRoot: string }): SallaTenantProvisioner {
  return {
    ensureAccount(merchantId, now) {
      const brandId = brandIdForMerchant(merchantId);
      const dataDir = join(deps.tenantsRoot, tenantDirName(merchantId));
      const existing = deps.registry.list().find((account) => account.brandId === brandId);
      if (existing?.status === 'active') return { accountId: existing.id, brandId, dataDir: existing.dataDir };
      if (existing?.status === 'suspended') {
        const resumed = deps.registry.resume(existing.id, SALLA_ACTOR, now);
        if (!resumed.ok) throw new SallaProvisioningError(resumed.refusal);
        return { accountId: existing.id, brandId, dataDir: existing.dataDir };
      }
      if (existing) throw new SallaProvisioningError(existing.status);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const created = deps.registry.create({
        label: `Salla store ${merchantId}`,
        transport: 'meta-cloud',
        brandId,
        dataDir,
        sessionDir: join(dataDir, DATA_DIRECTORIES.session.dir),
      }, SALLA_ACTOR, now);
      if (!created.ok) throw new SallaProvisioningError(created.refusal);
      return { accountId: created.value.id, brandId, dataDir };
    },
    suspendAccount(accountId, now) {
      const account = deps.registry.get(accountId);
      if (account?.status !== 'active') return;
      const result = deps.registry.suspend(accountId, SALLA_ACTOR, 'Salla app uninstalled', now);
      if (!result.ok) throw new SallaProvisioningError(result.refusal);
    },
  };
}
