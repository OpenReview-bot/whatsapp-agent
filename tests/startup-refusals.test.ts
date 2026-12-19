import { describe, expect, it } from 'bun:test';
import {
  classifyMigrationRefusal,
  isTransientStartupRefusal,
  StartupRefusalError,
} from '../src/server/startup-refusals';

describe('Startup refusal taxonomy', () => {
  it('classifies empty unmigrated DB as schema-not-yet-migrated', () => {
    const err = classifyMigrationRefusal(
      { appliedMigrations: [], tableCount: 0 },
      'database has no applied migrations',
    );
    expect(err).toBeInstanceOf(StartupRefusalError);
    if (!(err instanceof StartupRefusalError)) throw new Error('expected StartupRefusalError');
    expect(err.kind).toBe('schema-not-yet-migrated');
    expect(isTransientStartupRefusal(err, true)).toBe(true);
    expect(isTransientStartupRefusal(err, false)).toBe(false);
  });

  it('classifies applied history with newer pending migrations as schema-migration-pending', () => {
    const err = classifyMigrationRefusal(
      { appliedMigrations: ['001_init'], tableCount: 12 },
      '002_add_brakes pending',
    );
    expect(err).toBeInstanceOf(StartupRefusalError);
    if (!(err instanceof StartupRefusalError)) throw new Error('expected StartupRefusalError');
    expect(err.kind).toBe('schema-migration-pending');
    expect(isTransientStartupRefusal(err, true)).toBe(true);
  });

  it('classifies existing tables with empty migration journal as plain Error (drift)', () => {
    const err = classifyMigrationRefusal(
      { appliedMigrations: [], tableCount: 5 },
      'migration journal missing',
    );
    expect(err).not.toBeInstanceOf(StartupRefusalError);
    expect(err.message).toContain('Schema drift detected');
    expect(isTransientStartupRefusal(err, true)).toBe(false);
  });
});
