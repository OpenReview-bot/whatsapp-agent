import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { isRecord, readChoice, readNullableSqliteNumber, readNullableSqliteText, readSqliteNumber, readSqliteRow, readSqliteText, sqliteTransaction } from './sqlite-values';
import { templateBodyVariableCount } from './template-variables';

/**
 * #417 slice 2: Meta template lifecycle.
 *
 * Meta owns template approval; this module keeps a local, normalized copy of
 * every template's lifecycle so broadcasts can fail fast on a template Meta
 * paused, rejected, or deleted instead of discovering it per send. Provider
 * statuses are normalized into a stable internal set; anything unrecognized
 * becomes 'unknown', which is visible and non-sendable rather than silently
 * treated as approved.
 */

export type MetaTemplateStatus = 'approved' | 'pending' | 'rejected' | 'paused' | 'disabled' | 'unknown';

export const META_TEMPLATE_STATUSES: readonly MetaTemplateStatus[] = [
  'approved', 'pending', 'rejected', 'paused', 'disabled', 'unknown',
];

/** A synced template older than this is reported stale (doctor/list), though an approved status stays sendable. */
export const META_TEMPLATE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const PROVIDER_STATUS_MAP: Record<string, MetaTemplateStatus> = {
  APPROVED: 'approved',
  PENDING: 'pending',
  PENDING_REVIEW: 'pending',
  IN_APPEAL: 'pending',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  // Meta pauses delivery when a template hits its quality/limit ceiling.
  LIMIT_EXCEEDED: 'paused',
  DISABLED: 'disabled',
  PENDING_DELETION: 'disabled',
  DELETED: 'disabled',
};

export function normalizeMetaTemplateStatus(providerStatus: unknown): MetaTemplateStatus {
  if (typeof providerStatus !== 'string') return 'unknown';
  return PROVIDER_STATUS_MAP[providerStatus.trim().toUpperCase()] ?? 'unknown';
}

export interface MetaTemplateButtonInfo {
  type: string;
  /** True when a URL button's URL carries a {{1}} suffix variable. */
  urlHasVariable: boolean;
}

export interface MetaTemplateRecord {
  name: string;
  language: string;
  status: MetaTemplateStatus;
  providerStatus: string;
  providerId?: string;
  category?: string;
  qualityScore?: string;
  rejectedReason?: string;
  bodyText?: string;
  bodyVariableCount?: number;
  headerFormat?: string;
  headerText?: string;
  headerVariableCount?: number;
  buttons?: MetaTemplateButtonInfo[];
  lastSyncedAt: number;
  /** Set when a complete sync stopped returning this template. */
  missingSince?: number;
}

export interface MetaTemplateSyncState {
  lastSyncAt: number;
  lastSyncComplete: boolean;
  templateCount: number;
  lastError?: string;
  lastErrorAt?: number;
}

/** One template as returned by the provider list endpoint, before normalization. */
export interface MetaProviderTemplate {
  providerId?: string;
  name: string;
  language: string;
  providerStatus: string;
  category?: string;
  qualityScore?: string;
  rejectedReason?: string;
  components?: unknown;
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

function componentVariableCount(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  try {
    return templateBodyVariableCount(text);
  } catch {
    // A malformed synced body must not crash sync; its count stays unknown
    // and count validation falls back to the campaign's own templateBody.
    return undefined;
  }
}

/** Extracts the send-relevant shape (body/header/buttons) from provider components. */
export function parseMetaTemplateComponents(components: unknown): Pick<
  MetaTemplateRecord, 'bodyText' | 'bodyVariableCount' | 'headerFormat' | 'headerText' | 'headerVariableCount' | 'buttons'
> {
  const parsed: ReturnType<typeof parseMetaTemplateComponents> = {};
  if (!Array.isArray(components)) return parsed;
  for (const raw of components) {
    if (!isRecord(raw) || typeof raw.type !== 'string') continue;
    const type = raw.type.toUpperCase();
    if (type === 'BODY') {
      const text = boundedString(raw.text, 4096);
      if (text !== undefined) {
        parsed.bodyText = text;
        parsed.bodyVariableCount = componentVariableCount(text);
      }
    } else if (type === 'HEADER') {
      const format = boundedString(raw.format, 32)?.toUpperCase();
      if (format) parsed.headerFormat = format;
      const text = boundedString(raw.text, 1024);
      if (text !== undefined) {
        parsed.headerText = text;
        parsed.headerVariableCount = componentVariableCount(text);
      }
    } else if (type === 'BUTTONS' && Array.isArray(raw.buttons)) {
      parsed.buttons = raw.buttons.filter(isRecord).map((button) => ({
        type: (boundedString(button.type, 32) ?? 'UNKNOWN').toUpperCase(),
        urlHasVariable: typeof button.url === 'string' && /\{\{\s*1\s*\}\}/.test(button.url),
      }));
    }
  }
  return parsed;
}

export function metaTemplateFromProvider(provider: MetaProviderTemplate, syncedAt: number): MetaTemplateRecord {
  const status = normalizeMetaTemplateStatus(provider.providerStatus);
  return {
    name: provider.name,
    language: provider.language,
    status,
    providerStatus: provider.providerStatus.trim().toUpperCase().slice(0, 64),
    ...(provider.providerId ? { providerId: provider.providerId } : {}),
    ...(provider.category ? { category: provider.category } : {}),
    ...(provider.qualityScore ? { qualityScore: provider.qualityScore } : {}),
    ...(status === 'rejected' && provider.rejectedReason ? { rejectedReason: provider.rejectedReason } : {}),
    ...parseMetaTemplateComponents(provider.components),
    lastSyncedAt: syncedAt,
  };
}

/**
 * Why a template may not dispatch right now, or null when it may.
 *
 * Backward compatibility: a template with no sync record at all (sync has
 * never run) keeps the pre-#417 behavior — the operator's explicit template
 * name stands. Once a sync has run, absence from the synced list is itself
 * evidence and blocks with an actionable reason.
 */
export function templateSendBlockReason(
  record: MetaTemplateRecord | undefined,
  syncState: MetaTemplateSyncState | undefined,
  templateName: string
): string | null {
  if (!record) {
    // lastSyncAt 0 means every sync so far failed: nothing was ever learned.
    if (!syncState || syncState.lastSyncAt <= 0) return null;
    return `Meta template "${templateName}" was not found in the synced template list; sync templates or check the template name and language`;
  }
  if (record.missingSince !== undefined) {
    return `Meta template "${templateName}" is no longer returned by Meta (deleted or moved); sync templates and choose an approved template`;
  }
  switch (record.status) {
    case 'approved':
      return null;
    case 'pending':
      return `Meta template "${templateName}" is still pending review at Meta; wait for approval or sync templates to refresh its status`;
    case 'rejected':
      return `Meta template "${templateName}" was rejected by Meta${record.rejectedReason ? ` (${record.rejectedReason})` : ''}; fix the template in Meta Business Manager and sync again`;
    case 'paused':
      return `Meta template "${templateName}" is paused by Meta (quality or limit); check its quality rating in Meta Business Manager, then sync templates`;
    case 'disabled':
      return `Meta template "${templateName}" is disabled at Meta; choose an approved template or sync templates`;
    default:
      return `Meta template "${templateName}" has an unrecognized provider status "${record.providerStatus}"; sync templates and verify it in Meta Business Manager before sending`;
  }
}

export function isMetaTemplateStale(record: MetaTemplateRecord, now: number): boolean {
  return now - record.lastSyncedAt > META_TEMPLATE_STALE_AFTER_MS;
}

/** A synced template with its current sendability, as operator surfaces report it. */
export interface MetaTemplateSummary extends MetaTemplateRecord {
  sendable: boolean;
  stale: boolean;
  blockReason: string | null;
}

export function describeMetaTemplate(
  record: MetaTemplateRecord,
  syncState: MetaTemplateSyncState | undefined,
  now: number
): MetaTemplateSummary {
  const blockReason = templateSendBlockReason(record, syncState, record.name);
  return { ...record, sendable: blockReason === null, stale: isMetaTemplateStale(record, now), blockReason };
}

interface TemplateRow {
  name: string;
  language: string;
  status: string;
  provider_status: string;
  provider_id: string | null;
  category: string | null;
  quality_score: string | null;
  rejected_reason: string | null;
  body_text: string | null;
  body_variable_count: number | null;
  header_format: string | null;
  header_text: string | null;
  header_variable_count: number | null;
  buttons_json: string | null;
  last_synced_at: number;
  missing_since: number | null;
}

function readTemplateRow(value: unknown): TemplateRow {
  const row = readSqliteRow(value);
  return {
    name: readSqliteText(row, 'name'),
    language: readSqliteText(row, 'language'),
    status: readSqliteText(row, 'status'),
    provider_status: readSqliteText(row, 'provider_status'),
    provider_id: readNullableSqliteText(row, 'provider_id'),
    category: readNullableSqliteText(row, 'category'),
    quality_score: readNullableSqliteText(row, 'quality_score'),
    rejected_reason: readNullableSqliteText(row, 'rejected_reason'),
    body_text: readNullableSqliteText(row, 'body_text'),
    body_variable_count: readNullableSqliteNumber(row, 'body_variable_count'),
    header_format: readNullableSqliteText(row, 'header_format'),
    header_text: readNullableSqliteText(row, 'header_text'),
    header_variable_count: readNullableSqliteNumber(row, 'header_variable_count'),
    buttons_json: readNullableSqliteText(row, 'buttons_json'),
    last_synced_at: readSqliteNumber(row, 'last_synced_at'),
    missing_since: readNullableSqliteNumber(row, 'missing_since'),
  };
}

function mapTemplate(value: unknown): MetaTemplateRecord {
  const row = readTemplateRow(value);
  let buttons: MetaTemplateButtonInfo[] | undefined;
  if (row.buttons_json) {
    const parsed: unknown = JSON.parse(row.buttons_json);
    if (Array.isArray(parsed)) {
      buttons = parsed.filter(isRecord).map((button) => ({
        type: typeof button.type === 'string' ? button.type : 'UNKNOWN',
        urlHasVariable: button.urlHasVariable === true,
      }));
    }
  }
  return {
    name: row.name,
    language: row.language,
    status: readChoice(row.status, META_TEMPLATE_STATUSES, 'meta template status'),
    providerStatus: row.provider_status,
    ...(row.provider_id ? { providerId: row.provider_id } : {}),
    ...(row.category ? { category: row.category } : {}),
    ...(row.quality_score ? { qualityScore: row.quality_score } : {}),
    ...(row.rejected_reason ? { rejectedReason: row.rejected_reason } : {}),
    ...(row.body_text ? { bodyText: row.body_text } : {}),
    ...(row.body_variable_count !== null ? { bodyVariableCount: row.body_variable_count } : {}),
    ...(row.header_format ? { headerFormat: row.header_format } : {}),
    ...(row.header_text ? { headerText: row.header_text } : {}),
    ...(row.header_variable_count !== null ? { headerVariableCount: row.header_variable_count } : {}),
    ...(buttons ? { buttons } : {}),
    lastSyncedAt: row.last_synced_at,
    ...(row.missing_since !== null ? { missingSince: row.missing_since } : {}),
  };
}

const TEMPLATE_COLUMNS = `name, language, status, provider_status, provider_id, category,
  quality_score, rejected_reason, body_text, body_variable_count, header_format,
  header_text, header_variable_count, buttons_json, last_synced_at, missing_since`;

/**
 * Runs one lifecycle sync against a page fetcher (the transport's
 * listTemplates). Pages are collected first and persisted in one
 * transaction, so a failed page leaves local state untouched; hitting the
 * page cap is a partial sync (no missing-template marking), not a failure.
 */
export async function syncMetaTemplateLifecycle(
  listPage: (options: { limit?: number; after?: string }) => Promise<{ templates: MetaProviderTemplate[]; nextCursor?: string }>,
  store: MetaTemplateStore,
  now: () => number,
  options: { pageSize?: number; maxPages?: number } = {}
): Promise<{ synced: number; complete: boolean; pages: number }> {
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? 50));
  const byKey = new Map<string, MetaTemplateRecord>();
  let after: string | undefined;
  let pages = 0;
  let complete = false;
  try {
    while (pages < maxPages) {
      const page = await listPage({ limit: options.pageSize, after });
      pages++;
      for (const provider of page.templates) {
        const record = metaTemplateFromProvider(provider, now());
        byKey.set(`${record.name}\u0000${record.language}`, record);
      }
      if (!page.nextCursor) {
        complete = true;
        break;
      }
      after = page.nextCursor;
    }
  } catch (err) {
    store.recordSyncFailure(err instanceof Error ? err.message : 'Meta template sync failed', now());
    throw err;
  }
  const records = [...byKey.values()];
  store.applySync(records, now(), complete);
  return { synced: records.length, complete, pages };
}

/** Local copy of Meta's template lifecycle, keyed by template name + language. */
export class MetaTemplateStore {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.meta-templates', [
      { version: 1, name: 'baseline', up: () => this.init() },
    ]);
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS meta_templates (
        name TEXT NOT NULL,
        language TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_status TEXT NOT NULL,
        provider_id TEXT,
        category TEXT,
        quality_score TEXT,
        rejected_reason TEXT,
        body_text TEXT,
        body_variable_count INTEGER,
        header_format TEXT,
        header_text TEXT,
        header_variable_count INTEGER,
        buttons_json TEXT,
        last_synced_at INTEGER NOT NULL,
        missing_since INTEGER,
        PRIMARY KEY (name, language)
      );
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS meta_template_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_sync_at INTEGER NOT NULL,
        last_sync_complete INTEGER NOT NULL,
        template_count INTEGER NOT NULL,
        last_error TEXT,
        last_error_at INTEGER
      );
    `);
  }

  getTemplate(name: string, language: string): MetaTemplateRecord | undefined {
    const row = this.db.query<unknown, [string, string]>(
      `SELECT ${TEMPLATE_COLUMNS} FROM meta_templates WHERE name = ? AND language = ?`
    ).get(name, language);
    return row ? mapTemplate(row) : undefined;
  }

  listTemplates(): MetaTemplateRecord[] {
    return this.db.query<unknown, []>(
      `SELECT ${TEMPLATE_COLUMNS} FROM meta_templates ORDER BY name, language`
    ).all().map(mapTemplate);
  }

  getSyncState(): MetaTemplateSyncState | undefined {
    const raw = this.db.query<unknown, []>(
      'SELECT last_sync_at, last_sync_complete, template_count, last_error, last_error_at FROM meta_template_sync_state WHERE id = 1'
    ).get();
    if (!raw) return undefined;
    const row = readSqliteRow(raw);
    const lastError = readNullableSqliteText(row, 'last_error');
    const lastErrorAt = readNullableSqliteNumber(row, 'last_error_at');
    return {
      lastSyncAt: readSqliteNumber(row, 'last_sync_at'),
      lastSyncComplete: readSqliteNumber(row, 'last_sync_complete') !== 0,
      templateCount: readSqliteNumber(row, 'template_count'),
      ...(lastError ? { lastError } : {}),
      ...(lastErrorAt !== null ? { lastErrorAt } : {}),
    };
  }

  /**
   * Persists one sync result atomically. A complete sync also marks templates
   * Meta stopped returning as missing; a partial sync never does, so an
   * interrupted pagination cannot make live templates look deleted.
   */
  applySync(records: readonly MetaTemplateRecord[], syncedAt: number, complete: boolean): void {
    sqliteTransaction(this.db, 'immediate', () => {
      for (const record of records) this.upsert(record);
      if (complete) {
        const seen = new Set(records.map((record) => `${record.name}\u0000${record.language}`));
        for (const existing of this.listTemplates()) {
          if (!seen.has(`${existing.name}\u0000${existing.language}`) && existing.missingSince === undefined) {
            this.db.query('UPDATE meta_templates SET missing_since = ? WHERE name = ? AND language = ?')
              .run(syncedAt, existing.name, existing.language);
          }
        }
      }
      this.db.query(`
        INSERT INTO meta_template_sync_state (id, last_sync_at, last_sync_complete, template_count, last_error, last_error_at)
        VALUES (1, ?, ?, ?, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET last_sync_at = excluded.last_sync_at,
          last_sync_complete = excluded.last_sync_complete,
          template_count = excluded.template_count, last_error = NULL, last_error_at = NULL
      `).run(syncedAt, complete ? 1 : 0, records.length);
    });
  }

  /** Records a failed sync without touching any template row. */
  recordSyncFailure(error: string, at: number): void {
    const bounded = error.slice(0, 500);
    this.db.query(`
      INSERT INTO meta_template_sync_state (id, last_sync_at, last_sync_complete, template_count, last_error, last_error_at)
      VALUES (1, 0, 0, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at
    `).run(bounded, at);
  }

  /** Applies a webhook status update; creates a visible record for an unknown template. */
  applyStatusUpdate(update: {
    name: string;
    language: string;
    providerStatus: string;
    providerId?: string;
    reason?: string;
  }, at: number): MetaTemplateRecord {
    const existing = this.getTemplate(update.name, update.language);
    const status = normalizeMetaTemplateStatus(update.providerStatus);
    const next: MetaTemplateRecord = {
      ...existing,
      name: update.name,
      language: update.language,
      status,
      providerStatus: update.providerStatus.trim().toUpperCase().slice(0, 64),
      ...(update.providerId ? { providerId: update.providerId } : {}),
      lastSyncedAt: at,
    };
    if (status === 'rejected' && update.reason) next.rejectedReason = update.reason.slice(0, 500);
    else delete next.rejectedReason;
    delete next.missingSince;
    this.upsert(next);
    return next;
  }

  applyQualityUpdate(update: { name: string; language: string; qualityScore: string }, at: number): void {
    const existing = this.getTemplate(update.name, update.language);
    if (!existing) return;
    this.upsert({ ...existing, qualityScore: update.qualityScore.slice(0, 32), lastSyncedAt: at });
  }

  private upsert(record: MetaTemplateRecord): void {
    this.db.query(`
      INSERT INTO meta_templates (${TEMPLATE_COLUMNS})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, language) DO UPDATE SET
        status = excluded.status, provider_status = excluded.provider_status,
        provider_id = excluded.provider_id, category = excluded.category,
        quality_score = excluded.quality_score, rejected_reason = excluded.rejected_reason,
        body_text = excluded.body_text, body_variable_count = excluded.body_variable_count,
        header_format = excluded.header_format, header_text = excluded.header_text,
        header_variable_count = excluded.header_variable_count, buttons_json = excluded.buttons_json,
        last_synced_at = excluded.last_synced_at, missing_since = excluded.missing_since
    `).run(
      record.name, record.language, record.status, record.providerStatus,
      record.providerId ?? null, record.category ?? null, record.qualityScore ?? null,
      record.rejectedReason ?? null, record.bodyText ?? null, record.bodyVariableCount ?? null,
      record.headerFormat ?? null, record.headerText ?? null, record.headerVariableCount ?? null,
      record.buttons ? JSON.stringify(record.buttons) : null, record.lastSyncedAt,
      record.missingSince ?? null
    );
  }
}
