import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';
import { ContactIdentityDirectory } from '../src/identity/contact-directory';
import { TeamCoordinatorRepository } from '../src/agent/team-coordinator/repository';
import { TeamPolicyStore } from '../src/agent/team-coordinator/policy-store';
import { CheckpointScheduler } from '../src/agent/team-coordinator/scheduler';
import { TeamInboundRouter } from '../src/agent/team-coordinator/routing';
import { TeamDraftRequestReceipts } from '../src/agent/team-coordinator/draft-request-receipts';
import { TeamOwnerChallengeStore } from '../src/agent/team-coordinator/executive/owner-challenge';
import { ContactOnboardingService } from '../src/agent/team-coordinator/executive/enrollment';
import { ExecutiveRoomBindingStore } from '../src/agent/team-coordinator/executive/room-binding';
import { ExecutiveReflectionRunner } from '../src/agent/team-coordinator/learning/reflection';
import { ExecutiveMemoryRepository } from '../src/agent/team-coordinator/learning/repository';
import { PlaybookRepository } from '../src/agent/team-coordinator/playbooks/repository';
import { TriggerBindingStore } from '../src/agent/team-coordinator/playbooks/triggers';
import { ProductionTeamCoordinatorHost } from '../src/agent/team-coordinator/production-host';
import { ProductionParticipantAuthorization } from '../src/agent/team-coordinator/production-participant-authorization';

// #248 part 3: the Team Coordinator modules that created their tables with no version record now go
// through the shared runner, so `db status` and an upgrade know where each one starts.
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function coordinatorDb() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const tasks = new TeamCoordinatorRepository(db);
  const workspaceId = crypto.randomUUID();
  const authority = { workspaceId, ownerId: crypto.randomUUID(), coordinatorId: crypto.randomUUID(),
    brandId: 'test-brand', transportAccountId: crypto.randomUUID() };
  const directory = new ContactIdentityDirectory({ verifyEvidence: () => true });
  const policy = new TeamPolicyStore(db, authority, directory);
  return { db, tasks, workspaceId, authority, directory, policy };
}

const MODULES: Array<[string, (f: ReturnType<typeof coordinatorDb>) => unknown]> = [
  ['team_coordinator.scheduler', (f) => new CheckpointScheduler(f.db, f.workspaceId)],
  ['team_coordinator.routing', (f) => new TeamInboundRouter(f.db, f.policy, f.directory)],
  ['team_coordinator.draft_requests', (f) => new TeamDraftRequestReceipts(f.db, { workspaceId: f.workspaceId, actorId: f.authority.ownerId }, () => true)],
  ['team_coordinator.owner_challenge', (f) => new TeamOwnerChallengeStore(f.db, () => undefined)],
  ['team_coordinator.enrollment', (f) => new ContactOnboardingService(f.db)],
  ['team_coordinator.rooms', (f) => new ExecutiveRoomBindingStore(f.db)],
  ['team_coordinator.learning_runs', (f) => new ExecutiveReflectionRunner(f.db)],
  ['team_coordinator.memory', (f) => new ExecutiveMemoryRepository(f.db)],
  ['team_coordinator.playbooks', (f) => new PlaybookRepository(f.db)],
  ['team_coordinator.triggers', (f) => new TriggerBindingStore(f.db)],
];

describe('Team Coordinator module schema versions (#248)', () => {
  for (const [store, open] of MODULES) {
    it(`${store} records version 1, and opening it again changes nothing`, () => {
      const fixture = coordinatorDb();
      open(fixture);
      expect(readSchemaVersions(fixture.db)).toContainEqual({ store, version: 1 });
      const tables = fixture.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
      open(fixture);
      expect(fixture.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()).toEqual(tables);
      fixture.db.close();
    });

    it(`${store} refuses a newer schema`, () => {
      const fixture = coordinatorDb();
      open(fixture);
      fixture.db.query('INSERT INTO schema_migrations (store, version, name, applied_at) VALUES (?, 2, ?, 0)').run(store, 'future');
      expect(() => open(fixture)).toThrow(/schema version 2/);
      fixture.db.close();
    });
  }

  it('an install from before versions keeps its rows and is stamped at version 1', () => {
    const fixture = coordinatorDb();
    expect(new PlaybookRepository(fixture.db)).toBeInstanceOf(PlaybookRepository);
    fixture.db.exec("DELETE FROM schema_migrations WHERE store = 'team_coordinator.playbooks'");
    const before = fixture.db.query("SELECT sql FROM sqlite_master WHERE name LIKE 'tc_playbook%' ORDER BY name").all();
    expect(new PlaybookRepository(fixture.db)).toBeInstanceOf(PlaybookRepository);
    expect(readSchemaVersions(fixture.db)).toContainEqual({ store: 'team_coordinator.playbooks', version: 1 });
    expect(fixture.db.query("SELECT sql FROM sqlite_master WHERE name LIKE 'tc_playbook%' ORDER BY name").all()).toEqual(before);
    fixture.db.close();
  });

  it('the host\'s participant tables record their version in the host file', () => {
    const home = mkdtempSync(join(tmpdir(), 'tc-host-versions-'));
    homes.push(home);
    const path = join(home, 'team-coordinator.sqlite');
    new Database(path).close();
    const setup = new ProductionTeamCoordinatorHost(path);
    setup.provision();
    setup.database.close();
    const host = new ProductionTeamCoordinatorHost(path);
    expect(new ProductionParticipantAuthorization(host, join(home, 'contact-identity.sqlite'), () => undefined))
      .toBeInstanceOf(ProductionParticipantAuthorization);
    // Version 3 partitions the #258 slice-11 consent-check audit by owner (slice 12).
    expect(readSchemaVersions(host.database)).toContainEqual({ store: 'team_coordinator.host.participants', version: 3 });
    host.database.close();
  });
});
