import { isRecord, parseJson } from './sqlite-values';
import type { DossierFactProvenance, DossierFactRecord } from './types';

/** Dossier fact provenance records (#625). Split out of db-decoders.ts for #270, which re-exports them. */

// --- #625 dossier fact provenance -------------------------------------------

export type DossierRecordKind = 'fact' | 'commitment';

export interface DossierCorrectionOutcome {
  changed: boolean;
  staled: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  retracted: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  surviving: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
}

export interface DossierReextractionOutcome {
  reactivated: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  retracted: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
  added: Array<{ kind: DossierRecordKind; record: DossierFactRecord }>;
}

export interface DossierFactAuditEntry {
  id: string;
  chatId: string;
  recordId: string;
  kind: DossierRecordKind;
  action: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface DossierExtractInput {
  text: string;
  sourceMessageIds?: string[];
}

export const DOSSIER_STATUSES: ReadonlySet<string> = new Set(['active', 'stale', 'retracted', 'superseded']);
export const DOSSIER_PROVENANCES: ReadonlySet<string> = new Set(['extraction', 'operator', 'unknown']);
export const DOSSIER_RETRACT_REASONS: ReadonlySet<string> = new Set([
  'source_edited', 'source_deleted', 'support_vanished', 'operator',
]);

/** Fact identity for re-extraction matching: whitespace/case-insensitive, never fuzzy. */
export function normalizeDossierFactText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isDossierFactRecord(value: unknown): value is DossierFactRecord {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && typeof value.text === 'string'
    && Array.isArray(value.sourceMessageIds)
    && value.sourceMessageIds.every((id: unknown) => typeof id === 'string')
    && typeof value.provenance === 'string' && DOSSIER_PROVENANCES.has(value.provenance)
    && typeof value.status === 'string' && DOSSIER_STATUSES.has(value.status)
    && typeof value.createdAt === 'number' && typeof value.updatedAt === 'number'
    && (value.retractReason === undefined
      || (typeof value.retractReason === 'string' && DOSSIER_RETRACT_REASONS.has(value.retractReason)));
}

/** Records from a meta column; legacy rows without meta synthesize unknown-provenance records. */
export function decodeDossierRecords(metaRaw: string | undefined, legacyTexts: string[], updatedAt: number): DossierFactRecord[] {
  const parsed = parseJson(metaRaw);
  if (Array.isArray(parsed)) {
    const records = parsed.filter(isDossierFactRecord);
    if (records.length > 0 || legacyTexts.length === 0) return records;
  }
  // Pre-#625 rows (or a meta column lost to an older writer): the texts are
  // real but their sources are not determinable — honest `unknown`, which
  // stales on the next correction in the chat instead of asserting forever.
  return legacyTexts.map((text, index) => ({
    id: `legacy:${index}:${normalizeDossierFactText(text).slice(0, 64)}`,
    text,
    sourceMessageIds: [],
    provenance: 'unknown' as const,
    status: 'active' as const,
    createdAt: updatedAt,
    updatedAt,
  }));
}

export function activeDossierTexts(records: DossierFactRecord[]): string[] {
  return records.filter((record) => record.status === 'active').map((record) => record.text);
}

export function newDossierRecord(
  text: string, provenance: DossierFactProvenance, sourceMessageIds: string[], now: number,
): DossierFactRecord {
  return {
    id: crypto.randomUUID(), text, sourceMessageIds: [...new Set(sourceMessageIds)],
    provenance, status: 'active', createdAt: now, updatedAt: now,
  };
}

/**
 * Reconcile an operator-supplied text list (PUT dossier, MCP replace) with
 * stored records: kept texts keep their records, removed texts retract as
 * operator edits, new texts become operator records. Tombstones survive.
 */
export function reconcileDossierRecords(
  existing: DossierFactRecord[], texts: string[], now: number,
): { records: DossierFactRecord[]; retracted: DossierFactRecord[] } {
  const wanted = new Map<string, string>();
  for (const text of texts) {
    const trimmed = text.trim();
    if (trimmed) wanted.set(normalizeDossierFactText(trimmed), trimmed);
  }
  const retracted: DossierFactRecord[] = [];
  const records = existing.map((record) => {
    if (record.status !== 'active' && record.status !== 'stale') return record;
    if (wanted.has(normalizeDossierFactText(record.text))) return record;
    const tombstone: DossierFactRecord = {
      ...record, status: 'retracted', retractedAt: now, retractReason: 'operator', updatedAt: now,
    };
    retracted.push(tombstone);
    return tombstone;
  });
  const live = new Set(records
    .filter((record) => record.status === 'active' || record.status === 'stale')
    .map((record) => normalizeDossierFactText(record.text)));
  for (const [key, text] of wanted) {
    if (!live.has(key)) records.push(newDossierRecord(text, 'operator', [], now));
  }
  return { records, retracted };
}
