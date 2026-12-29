import { BASE_URL, handleResponse } from './http';
import { array, fields, numberRecord, string } from './response-contract-primitives';

/** #929: the owner's secret-free export and its guarded restore. */
export const PORTABLE_EXPORT_URL = `${BASE_URL}/owner/portable/export`;
const restored = fields({ snapshotId: string, rows: numberRecord });
const undone = fields({ rows: numberRecord });
const snapshots = fields({ snapshots: array(string) });

/** A restore or undo needs the dashboard token typed again. */
const confirm = (token: string): Record<string, string> => ({ 'X-Owner-Confirm': token });

export const portableExportApi = {
  async restore(file: Blob, token: string): Promise<{ snapshotId: string; rows: Record<string, number> }> {
    const res = await fetch(`${BASE_URL}/owner/portable/restore`, { method: 'POST', headers: { ...confirm(token), 'Content-Type': 'application/gzip' }, body: file });
    return handleResponse(res, 'Restore failed', restored);
  },
  async snapshots(signal?: AbortSignal): Promise<string[]> {
    return (await handleResponse(await fetch(`${BASE_URL}/owner/portable/restore-snapshots`, { cache: 'no-store', signal }), 'Failed to load restore snapshots', snapshots)).snapshots;
  },
  async undo(snapshotId: string, token: string): Promise<Record<string, number>> {
    const res = await fetch(`${BASE_URL}/owner/portable/restore-snapshots/${encodeURIComponent(snapshotId)}/undo`, { method: 'POST', headers: confirm(token) });
    return (await handleResponse(res, 'Undo failed', undone)).rows;
  },
};

/** When a snapshot was taken, read from its id (rs_<ms>_<uuid>). */
export function snapshotTime(id: string): number | undefined {
  const match = /^rs_(\d+)_/.exec(id);
  return match ? Number(match[1]) : undefined;
}
