/**
 * Contact dossier storage for SqliteStore, moved out of db.ts (#270) with no behavior change:
 * dossier reads and writes, operator facts and commitments, extraction updates, corrections,
 * re-extraction and the dossier fact audit trail.
 */
import type { Database } from 'bun:sqlite';
import { scrubCredentials } from './learning-memory';
import { isRecord } from './sqlite-values';
import type { ContactDossier, ContactStage, DossierFactRecord } from './types';
import {
  sqliteRow,
  textColumn,
  numberColumn,
  optionalText,
  enumColumn,
  parseJson,
  stringArray,
  normalizeDossierFactText,
  decodeDossierRecords,
  activeDossierTexts,
  newDossierRecord,
  reconcileDossierRecords,
  type DossierRecordKind,
  type DossierCorrectionOutcome,
  type DossierReextractionOutcome,
  type DossierFactAuditEntry,
  type DossierExtractInput,
} from './db-decoders';

export class DossierStore {
  constructor(
    private readonly db: Database,
    /** #585: SqliteStore rebuilds the chat's search text after a dossier write. */
    private readonly refreshChatSearchText: (chatId: string) => void,
  ) {}

  saveDossier(dossier: ContactDossier) {
    const now = dossier.updatedAt ?? Date.now();
    // #625: records are the source of truth when supplied; a bare text list
    // (operator PUT / legacy writers) reconciles against stored records so
    // provenance and tombstones survive an operator edit.
    const stored = dossier.factRecords && dossier.commitmentRecords ? undefined : this.getDossier(dossier.chatId);
    const factReconcile = dossier.factRecords
      ? { records: dossier.factRecords, retracted: [] as DossierFactRecord[] }
      : reconcileDossierRecords(stored?.factRecords ?? [], dossier.facts ?? [], now);
    const commitmentReconcile = dossier.commitmentRecords
      ? { records: dossier.commitmentRecords, retracted: [] as DossierFactRecord[] }
      : reconcileDossierRecords(stored?.commitmentRecords ?? [], dossier.commitments ?? [], now);
    const factRecords = factReconcile.records;
    const commitmentRecords = commitmentReconcile.records;
    const stmt = this.db.prepare(`
      INSERT INTO contact_dossiers (chat_id, name, phone, stage, facts_json, commitments_json, facts_meta_json, commitments_meta_json, preferred_tone, notes, updated_at)
      VALUES ($chat_id, $name, $phone, $stage, $facts_json, $commitments_json, $facts_meta_json, $commitments_meta_json, $preferred_tone, $notes, $updated_at)
      ON CONFLICT(chat_id) DO UPDATE SET
        name = excluded.name,
        phone = COALESCE(excluded.phone, contact_dossiers.phone),
        stage = excluded.stage,
        facts_json = excluded.facts_json,
        commitments_json = excluded.commitments_json,
        facts_meta_json = excluded.facts_meta_json,
        commitments_meta_json = excluded.commitments_meta_json,
        preferred_tone = excluded.preferred_tone,
        notes = excluded.notes,
        updated_at = excluded.updated_at;
    `);

    stmt.run({
      $chat_id: dossier.chatId,
      $name: dossier.name,
      $phone: dossier.phone ?? null,
      $stage: dossier.stage ?? 'lead',
      $facts_json: JSON.stringify(activeDossierTexts(factRecords)),
      $commitments_json: JSON.stringify(activeDossierTexts(commitmentRecords)),
      $facts_meta_json: JSON.stringify(factRecords),
      $commitments_meta_json: JSON.stringify(commitmentRecords),
      $preferred_tone: dossier.preferredTone ?? null,
      $notes: dossier.notes ?? null,
      $updated_at: now
    });
    for (const record of factReconcile.retracted) {
      this.recordDossierAudit(dossier.chatId, 'fact', record.id, 'retracted', { reason: 'operator' }, now);
    }
    for (const record of commitmentReconcile.retracted) {
      this.recordDossierAudit(dossier.chatId, 'commitment', record.id, 'retracted', { reason: 'operator' }, now);
    }
    // #585: the contact name/phone are part of the chat's discovery blob.
    this.refreshChatSearchText(dossier.chatId);
  }

  private recordDossierAudit(
    chatId: string, kind: DossierRecordKind, recordId: string, action: string,
    detail: Record<string, unknown>, now: number,
  ): void {
    // Audit detail carries ids/reasons/counts only — never fact text, so a
    // retracted fact's content cannot leak through the audit trail.
    this.db.prepare(`
      INSERT INTO dossier_fact_audit (id, chat_id, record_id, kind, action, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?);
    `).run(crypto.randomUUID(), chatId, recordId, kind, action, JSON.stringify(detail), now);
  }

  /** #625: the dossier fact audit trail (newest last), for operator surfaces. */
  getDossierFactAudit(chatId: string, limit = 200): DossierFactAuditEntry[] {
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit) || 200), 1000);
    const rows = this.db.query(
      'SELECT * FROM dossier_fact_audit WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?;'
    ).all(chatId, safeLimit);
    return rows.map((value) => {
      const row = sqliteRow(value);
      const detail = parseJson(optionalText(row, 'detail_json'));
      return {
        id: textColumn(row, 'id'),
        chatId: textColumn(row, 'chat_id'),
        recordId: textColumn(row, 'record_id'),
        kind: enumColumn(row, 'kind', 'fact', 'commitment'),
        action: textColumn(row, 'action'),
        detail: isRecord(detail) ? detail : {},
        createdAt: numberColumn(row, 'created_at'),
      };
    });
  }

  getDossier(chatId: string, asOfTimestamp?: number): ContactDossier | undefined {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const result = hasCutoff
      ? this.db.query('SELECT * FROM contact_dossiers WHERE chat_id = ? AND updated_at <= ? LIMIT 1;').get(chatId, asOfTimestamp)
      : this.db.query('SELECT * FROM contact_dossiers WHERE chat_id = ? LIMIT 1;').get(chatId);
    if (result === null) return undefined;
    const row = sqliteRow(result);
    return this.decodeDossierRow(row);
  }

  decodeDossierRow(row: Record<string, unknown>): ContactDossier {
    const updatedAt = numberColumn(row, 'updated_at');
    const legacyFacts = stringArray(parseJson(optionalText(row, 'facts_json'))) ?? [];
    const legacyCommitments = stringArray(parseJson(optionalText(row, 'commitments_json'))) ?? [];
    // Meta columns arrive with #625's migration; rows read before it ran
    // (or written by an older build) decode as unknown-provenance records.
    const factRecords = decodeDossierRecords(
      row.facts_meta_json === undefined || row.facts_meta_json === null ? undefined : textColumn(row, 'facts_meta_json'),
      legacyFacts, updatedAt,
    );
    const commitmentRecords = decodeDossierRecords(
      row.commitments_meta_json === undefined || row.commitments_meta_json === null ? undefined : textColumn(row, 'commitments_meta_json'),
      legacyCommitments, updatedAt,
    );
    return {
      chatId: textColumn(row, 'chat_id'),
      name: textColumn(row, 'name'),
      phone: optionalText(row, 'phone'),
      stage: row.stage === null ? 'lead' : enumColumn(row, 'stage', 'lead', 'qualified', 'negotiation', 'customer', 'vip', 'archived'),
      facts: activeDossierTexts(factRecords),
      commitments: activeDossierTexts(commitmentRecords),
      factRecords,
      commitmentRecords,
      preferredTone: optionalText(row, 'preferred_tone'),
      notes: optionalText(row, 'notes'),
      updatedAt
    };
  }

  listDossiers(limit = 500, offset = 0): ContactDossier[] {
    const safeLimit = Math.min(Math.max(1, limit), 500);
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    const rows = this.db
      .query('SELECT * FROM contact_dossiers ORDER BY updated_at DESC, chat_id ASC LIMIT ? OFFSET ?;')
      .all(safeLimit, safeOffset);
    return rows.map((row) => this.decodeDossierRow(sqliteRow(row)));
  }

  private emptyDossier(chatId: string): ContactDossier {
    return {
      chatId,
      name: chatId.split('@')[0] ?? chatId,
      stage: 'lead',
      facts: [],
      commitments: [],
      factRecords: [],
      commitmentRecords: [],
      updatedAt: Date.now()
    };
  }

  addFactToDossier(chatId: string, fact: string) {
    this.addOperatorDossierRecord(chatId, 'fact', fact);
  }

  addCommitmentToDossier(chatId: string, commitment: string) {
    this.addOperatorDossierRecord(chatId, 'commitment', commitment);
  }

  private addOperatorDossierRecord(chatId: string, kind: DossierRecordKind, text: string) {
    const existing = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const records = kind === 'fact' ? (existing.factRecords ?? []) : (existing.commitmentRecords ?? []);
    const key = normalizeDossierFactText(text);
    if (records.some((record) => record.status === 'active' && normalizeDossierFactText(record.text) === key)) return;
    const now = Date.now();
    const record = newDossierRecord(text, 'operator', [], now);
    records.push(record);
    existing.updatedAt = now;
    this.saveDossier(existing);
    this.recordDossierAudit(chatId, kind, record.id, 'created', { provenance: 'operator' }, now);
  }

  updateDossierExtracts(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage;
    /** #625: messages that fed this extraction; stamped onto new records as support. */
    sourceMessageIds?: string[];
  }) {
    this.db.transaction(() => this.updateDossierExtractsInner(chatId, updates))();
  }

  private updateDossierExtractsInner(chatId: string, updates: {
    facts?: string[]; commitments?: string[]; stage?: ContactStage;
    sourceMessageIds?: string[];
  }) {
    const existing = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const now = Date.now();
    const sources = [...new Set((updates.sourceMessageIds ?? []).filter((id) => typeof id === 'string' && id))];
    let modified = false;

    const mergeExtracts = (records: DossierFactRecord[], texts: string[] | undefined, kind: DossierRecordKind) => {
      for (const raw of texts ?? []) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const safe = scrubCredentials(raw.trim());
        if (!safe) continue;
        const key = normalizeDossierFactText(safe);
        const live = records.find((record) =>
          (record.status === 'active' || record.status === 'stale')
          && normalizeDossierFactText(record.text) === key);
        if (live) {
          // Same fact supported by another message: widen its support so a
          // later correction of one source cannot retract it alone (#625).
          const merged = [...new Set([...live.sourceMessageIds, ...sources])];
          if (merged.length !== live.sourceMessageIds.length) {
            live.sourceMessageIds = merged;
            live.updatedAt = now;
            modified = true;
          }
          continue;
        }
        const record = newDossierRecord(safe, 'extraction', sources, now);
        records.push(record);
        modified = true;
        this.recordDossierAudit(chatId, kind, record.id, 'created', {
          provenance: 'extraction', sourceCount: sources.length,
        }, now);
      }
    };

    existing.factRecords = existing.factRecords ?? [];
    existing.commitmentRecords = existing.commitmentRecords ?? [];
    mergeExtracts(existing.factRecords, updates.facts, 'fact');
    mergeExtracts(existing.commitmentRecords, updates.commitments, 'commitment');

    if (updates.stage && existing.stage !== updates.stage) {
      existing.stage = updates.stage;
      modified = true;
    }

    if (modified) {
      existing.updatedAt = now;
      this.saveDossier(existing);
    }
  }

  /**
   * #625: apply a message edit/delete (#495) to dossier provenance,
   * synchronously and fail-safe. Edits stale every record the message
   * supports (re-extraction decides what survives); deletes retract
   * records whose only support was the deleted message and narrow the
   * support of multi-source records. Operator records are immune;
   * unknown-provenance records stale on any correction in the chat.
   * Idempotent: tombstones are never touched twice.
   */
  applyDossierCorrection(
    chatId: string, messageId: string, kind: 'edit' | 'delete', now = Date.now(),
  ): DossierCorrectionOutcome {
    return this.db.transaction(() => this.applyDossierCorrectionInner(chatId, messageId, kind, now))();
  }

  private applyDossierCorrectionInner(
    chatId: string, messageId: string, kind: 'edit' | 'delete', now: number,
  ): DossierCorrectionOutcome {
    const outcome: DossierCorrectionOutcome = { changed: false, staled: [], retracted: [], surviving: [] };
    const dossier = this.getDossier(chatId);
    if (!dossier) return outcome;

    const apply = (records: DossierFactRecord[], recordKind: DossierRecordKind) => {
      for (const record of records) {
        if (record.provenance === 'operator') continue;
        if (record.status !== 'active' && record.status !== 'stale') continue;
        const supports = record.sourceMessageIds.includes(messageId);
        if (!supports && record.provenance !== 'unknown') continue;
        if (kind === 'delete' && supports) {
          record.sourceMessageIds = record.sourceMessageIds.filter((id) => id !== messageId);
          if (record.sourceMessageIds.length === 0) {
            record.status = 'retracted';
            record.retractedAt = now;
            record.retractReason = 'source_deleted';
            record.staleSince = undefined;
            record.updatedAt = now;
            outcome.retracted.push({ kind: recordKind, record });
            this.recordDossierAudit(chatId, recordKind, record.id, 'retracted', {
              reason: 'source_deleted', sourceMessageId: messageId,
            }, now);
          } else {
            record.updatedAt = now;
            outcome.surviving.push({ kind: recordKind, record });
            this.recordDossierAudit(chatId, recordKind, record.id, 'source_removed', {
              sourceMessageId: messageId, remainingSources: record.sourceMessageIds.length,
            }, now);
          }
          outcome.changed = true;
          continue;
        }
        if (record.status === 'active') {
          record.status = 'stale';
          record.staleSince = now;
          record.updatedAt = now;
          outcome.staled.push({ kind: recordKind, record });
          this.recordDossierAudit(chatId, recordKind, record.id, 'staled', {
            reason: kind === 'edit' ? 'source_edited' : 'source_deleted',
            sourceMessageId: messageId,
            provenance: record.provenance,
          }, now);
          outcome.changed = true;
        }
      }
    };

    apply(dossier.factRecords ?? [], 'fact');
    apply(dossier.commitmentRecords ?? [], 'commitment');
    if (outcome.changed) {
      dossier.updatedAt = now;
      this.saveDossier(dossier);
    }
    return outcome;
  }

  /**
   * #625: resolve stale records against a fresh extraction over corrected
   * text. A stale record the corrected text still supports reactivates; one
   * whose support vanished retracts; new extractions become active records
   * (a 1:1 stale→new mapping in a kind links the tombstone as superseded).
   * Active records the extraction did not mention are untouched: the window
   * is bounded, so absence from one window is not proof of retraction.
   */
  resolveDossierReextraction(chatId: string, input: {
    facts: DossierExtractInput[]; commitments: DossierExtractInput[];
    triggerMessageIds?: string[]; now?: number;
  }): DossierReextractionOutcome {
    return this.db.transaction(() => this.resolveDossierReextractionInner(chatId, input))();
  }

  private resolveDossierReextractionInner(chatId: string, input: {
    facts: DossierExtractInput[]; commitments: DossierExtractInput[];
    triggerMessageIds?: string[]; now?: number;
  }): DossierReextractionOutcome {
    const now = input.now ?? Date.now();
    const outcome: DossierReextractionOutcome = { reactivated: [], retracted: [], added: [] };
    const dossier = this.getDossier(chatId) ?? this.emptyDossier(chatId);
    const triggers = [...new Set(input.triggerMessageIds ?? [])];

    const resolve = (records: DossierFactRecord[], extracted: DossierExtractInput[], kind: DossierRecordKind) => {
      const stale = records.filter((record) => record.status === 'stale');
      const extractedByKey = new Map<string, DossierExtractInput>();
      for (const entry of extracted) {
        if (typeof entry.text !== 'string' || !entry.text.trim()) continue;
        const safe = scrubCredentials(entry.text.trim());
        if (safe) extractedByKey.set(normalizeDossierFactText(safe), { ...entry, text: safe });
      }
      const vanished: DossierFactRecord[] = [];
      for (const record of stale) {
        const match = extractedByKey.get(normalizeDossierFactText(record.text));
        if (match) {
          record.status = 'active';
          record.staleSince = undefined;
          record.sourceMessageIds = [...new Set([
            ...(match.sourceMessageIds ?? []),
            ...record.sourceMessageIds.filter((id) => !triggers.includes(id)),
          ])];
          if (record.sourceMessageIds.length === 0) record.sourceMessageIds = triggers;
          record.provenance = 'extraction';
          record.updatedAt = now;
          extractedByKey.delete(normalizeDossierFactText(record.text));
          outcome.reactivated.push({ kind, record });
          this.recordDossierAudit(chatId, kind, record.id, 'reactivated', {
            sourceCount: record.sourceMessageIds.length,
          }, now);
        } else {
          vanished.push(record);
        }
      }
      const addedHere: DossierFactRecord[] = [];
      for (const entry of extractedByKey.values()) {
        const key = normalizeDossierFactText(entry.text);
        const live = records.find((record) => record.status === 'active'
          && normalizeDossierFactText(record.text) === key);
        if (live) {
          live.sourceMessageIds = [...new Set([...live.sourceMessageIds, ...(entry.sourceMessageIds ?? [])])];
          live.updatedAt = now;
          continue;
        }
        const record = newDossierRecord(
          entry.text, 'extraction',
          entry.sourceMessageIds?.length ? entry.sourceMessageIds : triggers, now,
        );
        records.push(record);
        addedHere.push(record);
        outcome.added.push({ kind, record });
        this.recordDossierAudit(chatId, kind, record.id, 'created', {
          provenance: 'extraction', via: 'reextraction', sourceCount: record.sourceMessageIds.length,
        }, now);
      }
      for (const record of vanished) {
        const superseded = vanished.length === 1 && addedHere.length === 1;
        record.status = superseded ? 'superseded' : 'retracted';
        record.retractedAt = now;
        record.retractReason = 'support_vanished';
        record.staleSince = undefined;
        if (superseded) record.supersededById = addedHere[0]?.id;
        record.updatedAt = now;
        outcome.retracted.push({ kind, record });
        this.recordDossierAudit(chatId, kind, record.id, superseded ? 'superseded' : 'retracted', {
          reason: 'support_vanished',
          ...(superseded ? { supersededById: record.supersededById } : {}),
        }, now);
      }
    };

    resolve(dossier.factRecords ?? [], input.facts, 'fact');
    resolve(dossier.commitmentRecords ?? [], input.commitments, 'commitment');
    dossier.updatedAt = now;
    this.saveDossier(dossier);
    return outcome;
  }

  /** #625: audit a re-extraction run that exhausted its attempts (facts stay stale, fail-safe). */
  recordDossierReextractionFailure(chatId: string, detail: { attempts: number; triggerMessageIds: string[] }, now = Date.now()): void {
    this.recordDossierAudit(chatId, 'fact', `reextract:${chatId}`, 'reextract_failed', {
      attempts: detail.attempts, triggerCount: detail.triggerMessageIds.length,
    }, now);
  }
}
