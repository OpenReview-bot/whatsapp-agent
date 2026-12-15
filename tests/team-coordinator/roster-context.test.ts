import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import {
  CeoExecutiveSettingsStore,
  MAX_ROSTER_CONTEXT,
  describeRosterMember,
} from '../../src/agent/team-coordinator/executive/ceo-settings';
import { TaskSwitchEngine } from '../../src/agent/task-switch-engine';
import { registerCeoExecutiveSettingsRoutes } from '../../src/server/team-coordinator-executive-routes';
import { dataFilePath } from '../../src/persistence/sqlite/data-files';
import { testDataDir } from '../helpers/test-data-dir';

const PREFIX = '/api/team-coordinator/v1/executive';
const stores: CeoExecutiveSettingsStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function newStore(path = ':memory:'): CeoExecutiveSettingsStore {
  const store = new CeoExecutiveSettingsStore(path);
  stores.push(store);
  return store;
}

describe('team roster context', () => {
  it('saves who a member is and what they own, keeps it on edits that leave it out, and clears it on request', () => {
    const store = newStore();
    const saved = store.upsertRosterMember({ name: 'Mona', role: 'Media buyer', phone: '+201000000011', context: '  Runs Meta and TikTok ads for all clients.  ' });
    expect(saved.context).toBe('Runs Meta and TikTok ads for all clients.');

    const renamed = store.upsertRosterMember({ id: saved.id, name: 'Mona Adel', role: 'Media buyer', phone: '+201000000011' });
    expect(renamed.name).toBe('Mona Adel');
    expect(renamed.context).toBe('Runs Meta and TikTok ads for all clients.');

    expect(store.upsertRosterMember({ id: saved.id, name: 'Mona Adel', role: 'Media buyer', phone: '+201000000011', context: '' }).context).toBe('');
    expect(store.upsertRosterMember({ name: 'Long', role: 'team', phone: '+201000000012', context: 'x'.repeat(MAX_ROSTER_CONTEXT + 50) }).context.length).toBe(MAX_ROSTER_CONTEXT);
  });

  it('changes a member number in place on edit, and refuses a number another member already has', () => {
    const store = newStore();
    const mona = store.upsertRosterMember({ name: 'Mona', role: 'ads', phone: '+201000000011', context: 'Ads' });
    store.upsertRosterMember({ name: 'Omar', role: 'design', phone: '+201000000022' });

    const moved = store.upsertRosterMember({ id: mona.id, name: 'Mona', role: 'ads', phone: '+201000000033' });
    expect(moved.id).toBe(mona.id);
    expect(moved.chatId).toBe('201000000033@s.whatsapp.net');
    expect(moved.context).toBe('Ads');
    expect(store.listRoster().length).toBe(2);

    expect(() => store.upsertRosterMember({ id: mona.id, name: 'Mona', role: 'ads', phone: '+201000000022' })).toThrow(/already belongs to Omar/);
    expect(() => store.upsertRosterMember({ name: 'Local', role: 'team', phone: '01000000044' })).toThrow(/country code/);
  });

  it('adds the column to a roster saved before it existed, keeping the members', () => {
    const dir = testDataDir('roster-context-migration');
    const first = newStore(dir);
    first.upsertRosterMember({ name: 'Old', role: 'team', phone: '+201000000055' });
    first.close();
    stores.splice(stores.indexOf(first), 1);
    // Rewind to a schema without the column, as a database from before this change.
    const raw = new Database(dataFilePath('executive', dir));
    raw.exec("ALTER TABLE team_roster DROP COLUMN context; DELETE FROM schema_migrations WHERE version >= 7;");
    raw.close();

    const reopened = newStore(dir);
    expect(reopened.listRoster().map((m) => [m.name, m.context])).toEqual([['Old', '']]);
    expect(reopened.upsertRosterMember({ name: 'Old', role: 'team', phone: '+201000000055', context: 'Owns invoices' }).context).toBe('Owns invoices');
  });

  it('serves the context through the roster API and rejects a context that is not text or too long', async () => {
    const store = newStore();
    const app = new Hono();
    registerCeoExecutiveSettingsRoutes(app, () => true, store);
    const put = (body: unknown) => app.request(`${PREFIX}/roster`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    const created = await put({ name: 'Sara', role: 'Account manager', phone: '+201000000066', context: 'Owns the Nile Clinics account.' });
    expect(created.status).toBe(200);
    const body: unknown = await created.json();
    const member = typeof body === 'object' && body !== null && 'member' in body ? body.member : undefined;
    expect(member).toMatchObject({ name: 'Sara', context: 'Owns the Nile Clinics account.' });

    expect((await put({ name: 'Sara', phone: '+201000000066', context: 42 })).status).toBe(400);
    expect((await put({ name: 'Sara', phone: '+201000000066', context: 'x'.repeat(MAX_ROSTER_CONTEXT + 1) })).status).toBe(400);
    const listed = await (await app.request(`${PREFIX}/roster`)).json();
    expect(JSON.stringify(listed)).toContain('Owns the Nile Clinics account.');
  });

  it('puts the responsibilities in the line the assistant reads, and uses them to pick an assignee', () => {
    const store = newStore();
    const mona = store.upsertRosterMember({ name: 'Mona', role: 'team', phone: '+201000000011', context: 'Runs paid campaigns and the ads budget' });
    const omar = store.upsertRosterMember({ name: 'Omar', role: 'team', phone: '+201000000022', context: 'Designs the brand visuals' });
    expect(describeRosterMember(mona)).toBe(`- [id: ${mona.id}] Mona (team): +201000000011 — responsible for: Runs paid campaigns and the ads budget`);
    expect(describeRosterMember(omar, 7)).toContain('responsible for: Designs…');

    const engine = new TaskSwitchEngine({ dbPath: ':memory:' });
    const [best] = engine.recommendAssignee(store.listRoster(true), ['campaigns', 'budget']);
    expect(best?.name).toBe('Mona');
  });
});
