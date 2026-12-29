import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { MediaTooLargeError, readRequestBodyBytesWithCap } from '../agent/media-bounds';
import { logEvent } from '../observability/safe-log';
import { MAX_PORTABLE_EXPORT_BYTES, PortableExportError, buildPortableExport, encodePortableExport } from '../persistence/portable-export';
import { PortableRestoreError, installId, listRestoreSnapshots, restorePortableExport, undoPortableRestore } from '../persistence/portable-restore';
import type { AuditChain } from '../security/audit-chain';
import { isAppLocalOwner, isAppOwnerSession } from './dashboard-auth';

/**
 * #929 part 3: the owner downloads the portable export and restores or undoes one. Writes need the
 * owner's session and the dashboard token typed again; without a token set there is no restore.
 * Every export, restore and undo lands in the audit chain. File names carry a date, never a phone.
 */
export interface PortableExportRoutesDeps {
  dataDir: () => string;
  audit: Pick<AuditChain, 'recordRead' | 'recordChange'>;
  /** The dashboard token the owner types again before a restore or undo. */
  ownerSecret?: string;
}

const BASE = '/api/owner/portable';
const CONFIRM_HEADER = 'x-owner-confirm';
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export function registerPortableExportRoutes(app: Hono, deps: PortableExportRoutesDeps): void {
  app.use(`${BASE}/*`, async (c, next) => {
    if (!isAppOwnerSession(app, c) && !isAppLocalOwner(app)) return c.json({ error: 'Owner access required' }, 403);
    return next();
  });

  let failures: number[] = [];
  /** The token typed again; refuses after five wrong tries in fifteen minutes. */
  const confirmed = (c: Context): Response | undefined => {
    if (!deps.ownerSecret) return c.json({ error: 'Set a dashboard token before restoring; a restore needs it typed again' }, 409);
    const now = Date.now();
    failures = failures.filter((at) => now - at < FAILURE_WINDOW_MS);
    if (failures.length >= MAX_FAILURES) return c.json({ error: 'Too many wrong tokens; try again later' }, 429);
    const typed = c.req.header(CONFIRM_HEADER) ?? '';
    if (typed && timingSafeEqual(digest(typed), digest(deps.ownerSecret))) return undefined;
    failures.push(now);
    return c.json({ error: 'Type the dashboard token again to confirm' }, 401);
  };

  app.get(`${BASE}/export`, () => {
    const dataDir = deps.dataDir();
    const id = installId(dataDir);
    const bytes = encodePortableExport(buildPortableExport({ dataDir, installId: id }));
    deps.audit.recordRead({ actor: 'owner', action: 'portable.export', entity: 'install', entityId: id });
    const day = new Date().toISOString().slice(0, 10);
    return new Response(Buffer.from(bytes), {
      headers: {
        'content-type': 'application/gzip',
        'content-disposition': `attachment; filename="whatsapp-agent-export-${day}.json.gz"`,
        'cache-control': 'no-store',
      },
    });
  });

  app.get(`${BASE}/restore-snapshots`, (c) => c.json({ snapshots: listRestoreSnapshots(deps.dataDir()) }));

  app.post(`${BASE}/restore`, async (c) => {
    const refused = confirmed(c);
    if (refused) return refused;
    let bytes: Buffer;
    try {
      bytes = await readRequestBodyBytesWithCap(c.req.raw, MAX_PORTABLE_EXPORT_BYTES);
    } catch (error) {
      if (error instanceof MediaTooLargeError) return c.json({ error: 'export file is too large' }, 413);
      throw error;
    }
    const dataDir = deps.dataDir();
    try {
      const result = restorePortableExport({ dataDir, bytes });
      deps.audit.recordChange({ actor: 'owner', action: 'portable.restore', entity: 'install', entityId: result.snapshotId }, null, { rows: result.rows });
      return c.json(result);
    } catch (error) {
      if (error instanceof PortableRestoreError || error instanceof PortableExportError) return c.json({ error: error.message }, 400);
      logEvent('error', 'portable_restore_failed', { error: error instanceof Error ? error.name : 'unknown' });
      return c.json({ error: 'Restore failed; if a snapshot was saved, undoing it puts back what changed' }, 500);
    }
  });

  app.post(`${BASE}/restore-snapshots/:snapshotId/undo`, (c) => {
    const refused = confirmed(c);
    if (refused) return refused;
    const snapshotId = c.req.param('snapshotId');
    try {
      const result = undoPortableRestore({ dataDir: deps.dataDir(), snapshotId });
      deps.audit.recordChange({ actor: 'owner', action: 'portable.restore.undo', entity: 'install', entityId: snapshotId }, null, { rows: result.rows });
      return c.json(result);
    } catch (error) {
      if (error instanceof PortableRestoreError) return c.json({ error: error.message }, 404);
      throw error;
    }
  });
}
