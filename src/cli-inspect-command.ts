/**
 * #1060 slice 2: `inspect status`, what support asks first when the agent is
 * down or wedged: how much is stored, how fresh it is, and which schema the
 * data directory is on. It reads the private copy of the main database, like
 * `chats` and `messages`, so it is safe while the agent runs, and it reports
 * counts and times only, never a name, number or message.
 */
import type { Database } from 'bun:sqlite';
import { openReadOnlyDatabase } from './persistence/sqlite/datastore';
import { readSchemaVersions, type SchemaVersion } from './persistence/sqlite/migrations';
import type { InspectionSnapshot } from './persistence/inspection-snapshot';
import { emit, withInspection } from './cli-read-commands';
import { DOSSIER_USAGE, inspectDossierCommand } from './cli-inspect-dossier';

export const INSPECT_USAGE = `Usage: bun run cli inspect status\n${DOSSIER_USAGE}`;

export interface InspectionStatus {
  chats: { direct: number; groups: number };
  messages: { total: number; newestAt: string | null };
  drafts: Record<string, number>;
  dossiers: number;
  schema: SchemaVersion[];
}

function count(db: Database, sql: string): number {
  return db.query<{ n: number }, []>(sql).get()?.n ?? 0;
}

export function readInspectionStatus(snapshot: Pick<InspectionSnapshot, 'path'>): InspectionStatus {
  const db = openReadOnlyDatabase(snapshot.path);
  try {
    const newest = db.query<{ at: number | null }, []>('SELECT MAX(timestamp) AS at FROM messages').get()?.at ?? null;
    const drafts = Object.fromEntries(
      db.query<{ status: string; n: number }, []>('SELECT status, COUNT(*) AS n FROM drafts GROUP BY status ORDER BY status')
        .all().map((row) => [row.status, row.n]),
    );
    return {
      chats: {
        direct: count(db, 'SELECT COUNT(*) AS n FROM chats WHERE COALESCE(is_group, 0) = 0'),
        groups: count(db, 'SELECT COUNT(*) AS n FROM chats WHERE is_group = 1'),
      },
      messages: { total: count(db, 'SELECT COUNT(*) AS n FROM messages'), newestAt: newest === null ? null : new Date(newest).toISOString() },
      drafts,
      dossiers: count(db, 'SELECT COUNT(*) AS n FROM contact_dossiers'),
      schema: readSchemaVersions(db),
    };
  } finally {
    db.close();
  }
}

export function formatInspectionStatus(status: InspectionStatus): string[] {
  const drafts = Object.entries(status.drafts).map(([state, n]) => `${state} ${n}`).join(', ') || 'none';
  return [
    `Chats: ${status.chats.direct} direct, ${status.chats.groups} groups`,
    `Messages: ${status.messages.total}, newest ${status.messages.newestAt ?? 'none'}`,
    `Drafts: ${drafts}`,
    `Contact dossiers: ${status.dossiers}`,
    `Schema: ${status.schema.map(({ store, version }) => `${store} v${version}`).join(', ')}`,
  ];
}

/** `status` reads counts and times only, so it leaves no audit row; `dossier` is audited. */
export function inspectCommand(args: string[], jsonMode: boolean): void {
  if (args[0] === 'dossier') {
    inspectDossierCommand(args.slice(1), jsonMode);
    return;
  }
  if (args[0] !== 'status' || args.length > 1) {
    console.error(INSPECT_USAGE);
    process.exitCode = 2;
    return;
  }
  withInspection('inspect', 'status', jsonMode, (snapshot) => {
    const status = readInspectionStatus(snapshot);
    emit('inspect', jsonMode, { status }, formatInspectionStatus(status));
  }, { audit: false });
}
