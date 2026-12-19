export type StartupRefusalKind =
  | 'schema-not-yet-migrated'
  | 'schema-migration-pending'
  | 'database-contract-unmet';

export class StartupRefusalError extends Error {
  readonly kind: StartupRefusalKind;

  constructor(kind: StartupRefusalKind, message: string) {
    super(message);
    this.name = 'StartupRefusalError';
    this.kind = kind;
  }
}

export interface MigrationRefusalState {
  appliedMigrations: readonly string[];
  tableCount: number;
}

/**
 * Separates expected transient provisioning states (brand-new empty DB or
 * newer pending migrations during a rolling deploy) from real schema drift
 * (existing tables with an empty/wiped migration journal).
 */
export function classifyMigrationRefusal(
  state: MigrationRefusalState,
  message: string,
): Error {
  if (state.appliedMigrations.length === 0 && state.tableCount === 0) {
    return new StartupRefusalError('schema-not-yet-migrated', message);
  }
  if (state.appliedMigrations.length > 0) {
    return new StartupRefusalError('schema-migration-pending', message);
  }
  return new Error(`Schema drift detected: ${message}`);
}

export function isTransientStartupRefusal(error: unknown, supervised: boolean): boolean {
  return supervised && error instanceof StartupRefusalError;
}
