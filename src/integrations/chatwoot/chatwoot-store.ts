import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { addColumnIfMissing, runMigrations } from '../../persistence/sqlite/migrations';
import { WEBHOOK_CLAIM_LEASE_MS, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_MAX_QUEUE_AGE_MS } from '../../crm/webhook-dispatcher';
import { DEFAULT_CHATWOOT_SETTINGS, withChatwootDefaults, type ChatwootInboxRoute, type ChatwootSettings, type ChatwootSettingsInput } from './chatwoot-types';

/**
 * #504: durable bridge state on the shared SQLite connection — settings,
 * chat↔conversation identity mapping, message↔message mapping (the loop
 * prevention ledger), the mirror outbox with the #453 claim-lease /
 * retry-ladder / dead-letter discipline, and the inbound webhook archive
 * (#468: archive → verify → accept, delivery-id dedupe).
 */

export interface ChatwootMapping {
  chatId: string;
  contactId?: number;
  conversationId?: number;
  /** #504 final: the inbox this conversation lives in (routed at creation). */
  inboxId?: number;
  /** #504 final: Chatwoot snooze expiry (epoch ms) while the chat is snoozed. */
  snoozeUntil?: number;
  lastStatus?: string;
  /** #504 depth: last label set both sides agreed on (canonical), and who set it. */
  labels?: string[];
  labelsOrigin?: 'whatsapp' | 'chatwoot';
  /** #504 depth: last synced local assignee (null = unassigned), and who set it. */
  assigneeLocal?: string | null;
  assigneeOrigin?: 'whatsapp' | 'chatwoot';
  /** #504 depth: who produced lastStatus (loop prevention for inbound applies). */
  statusOrigin?: 'whatsapp' | 'chatwoot';
  createdAt: number;
  updatedAt: number;
}

/** #504 depth: one auditable sync decision. Detail never carries message content. */
export interface ChatwootSyncAudit {
  id: string;
  chatId: string;
  kind: 'labels' | 'assignment' | 'status' | 'media' | 'reaction' | 'template' | 'snooze' | 'route' | 'location' | 'contact' | 'live-location';
  origin: 'whatsapp' | 'chatwoot';
  detail: string;
  createdAt: number;
}

export interface ChatwootStagedMedia {
  id: string;
  chatId: string;
  waMessageId: string;
  kind: string;
  mimeType: string;
  fileName: string;
  bytes: Uint8Array;
  createdAt: number;
  expiresAt: number;
}

export interface ChatwootSyncCounts {
  labelsSynced: number;
  assignmentsSynced: number;
  statusSynced: number;
  mediaMirrored: number;
  mediaFailed: number;
  unmappedAssignments: number;
  /** #504 final counters. */
  reactionsMirrored: number;
  /** #504 remainder counters. */
  reactionRemovalsMirrored: number;
  locationsMirrored: number;
  /** #504 inbound-pin counters: customer pins mirrored / held for invalid coordinates. */
  inboundLocationsMirrored: number;
  inboundLocationsBlocked: number;
  /** #504 inbound-card counters: customer cards mirrored / held for invalid fields. */
  inboundContactCardsMirrored: number;
  inboundContactCardsBlocked: number;
  /**
   * #504 live-location counters: mirrored messages (starts, updates and
   * settlements), settlements inside that count, updates coalesced by
   * the rate bound, out-of-order updates dropped as stale, and shares
   * held for invalid coordinates.
   */
  liveUpdatesMirrored: number;
  liveLocationsEnded: number;
  liveUpdatesCoalesced: number;
  liveUpdatesStale: number;
  inboundLiveBlocked: number;
  templatesMirrored: number;
  snoozesExpired: number;
}

/** #504: mirror-side live-share state (ordering, rate bound, settlement). */
export interface ChatwootLiveSession {
  chatId: string;
  senderId: string;
  /** 'incoming' customer shares; 'outgoing' owner shares (senderId 'owner'). */
  direction: 'incoming' | 'outgoing';
  /** Group attribution for settlement messages the sweep enqueues. */
  senderName?: string;
  anchorWaMessageId: string;
  lastSequence: number;
  /** Position of the last mirrored message: the moved-enough baseline. */
  mirroredLatitude: number;
  mirroredLongitude: number;
  /** Latest accepted position, mirrored or coalesced. */
  lastLatitude: number;
  lastLongitude: number;
  lastMirroredAt: number;
  lastUpdateAt: number;
  startedAt: number;
  expiresAt?: number;
  endedAt?: number;
}

export interface ChatwootMessageMapping {
  waMessageId: string;
  chatwootMessageId: number;
  chatId: string;
  origin: 'mirror' | 'chatwoot';
  createdAt: number;
}

export type ChatwootDeliveryState = 'pending' | 'failed' | 'delivered' | 'dead';

export interface ChatwootDelivery {
  id: string;
  idempotencyKey: string;
  event: string;
  chatId: string;
  payload: Record<string, unknown>;
  state: ChatwootDeliveryState;
  attemptCount: number;
  nextAttemptAt?: number;
  claimToken?: string;
  lastError?: string;
  enqueuedAt: number;
  deliveredAt?: number;
  updatedAt: number;
}

export interface ChatwootHealth {
  pending: number;
  failed: number;
  dead: number;
  delivered: number;
  mappings: number;
  /** #504 depth: inbound media bytes staged for upload (count + total bytes). */
  stagedMedia: number;
  stagedMediaBytes: number;
  /** #504 final: conversations currently snoozed in Chatwoot, and overdue ones. */
  snoozed: number;
  overdueSnoozes: number;
  lastSyncAt?: number;
  pausedReason?: string;
  lastError?: string;
}

export interface ChatwootBridgeState {
  pausedReason?: string;
  pausedAt?: number;
  lastError?: string;
  lastSyncAt?: number;
  botSenderId?: number;
}

export type ChatwootInboundState = 'received' | 'rejected' | 'processed' | 'ignored' | 'failed';

export interface ChatwootInboundRecord {
  id: string;
  deliveryKey: string;
  state: ChatwootInboundState;
  detail?: string;
  receivedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function syncOrigin(value: string | null): 'whatsapp' | 'chatwoot' | undefined {
  return value === 'whatsapp' || value === 'chatwoot' ? value : undefined;
}

/** Stored routes are re-validated on read; malformed rows drop, never guess. */
function parseInboxRoutes(raw: string): ChatwootInboxRoute[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const routes: ChatwootInboxRoute[] = [];
    for (const item of parsed.slice(0, 20)) {
      if (!isRecord(item) || typeof item.inboxId !== 'number' || !Number.isInteger(item.inboxId) || item.inboxId < 1) continue;
      if (!isRecord(item.match)) continue;
      const match: ChatwootInboxRoute['match'] = {};
      if (typeof item.match.tag === 'string' && item.match.tag) match.tag = item.match.tag;
      if (typeof item.match.phonePrefix === 'string' && /^\d{1,15}$/.test(item.match.phonePrefix)) match.phonePrefix = item.match.phonePrefix;
      if (item.match.chatKind === 'direct' || item.match.chatKind === 'lid' || item.match.chatKind === 'group') match.chatKind = item.match.chatKind;
      if (match.tag === undefined && match.phonePrefix === undefined && match.chatKind === undefined) continue;
      routes.push({ inboxId: item.inboxId, match });
    }
    return routes;
  } catch {
    return [];
  }
}

function parsePayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const INBOUND_RETENTION_MS = 30 * 24 * 3_600_000;
/** Staged inbound media outlives the mirror queue age (24h) by a small margin, then expires. */
const MEDIA_STAGE_TTL_MS = 25 * 3_600_000;

export class ChatwootStore {
  constructor(
    private readonly db: Database,
    private readonly brandId = 'default',
  ) {
    runMigrations(this.db, 'chatwoot', [
      {
        version: 1,
        name: 'chatwoot-bridge-baseline',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS chatwoot_settings (
              brand_id TEXT PRIMARY KEY,
              enabled INTEGER NOT NULL DEFAULT 0,
              base_url TEXT NOT NULL DEFAULT '',
              account_id INTEGER NOT NULL DEFAULT 0,
              inbox_id INTEGER NOT NULL DEFAULT 0,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chatwoot_bridge_state (
              brand_id TEXT PRIMARY KEY,
              paused_reason TEXT,
              paused_at INTEGER,
              last_error TEXT,
              last_sync_at INTEGER,
              bot_sender_id INTEGER,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chatwoot_mappings (
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              contact_id INTEGER,
              conversation_id INTEGER,
              last_status TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY(brand_id, chat_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chatwoot_mappings_conversation
              ON chatwoot_mappings(brand_id, conversation_id);
            CREATE TABLE IF NOT EXISTS chatwoot_message_map (
              brand_id TEXT NOT NULL,
              wa_message_id TEXT NOT NULL,
              chatwoot_message_id INTEGER NOT NULL,
              chat_id TEXT NOT NULL,
              origin TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              PRIMARY KEY(brand_id, wa_message_id)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_message_map_cw
              ON chatwoot_message_map(brand_id, chatwoot_message_id);
            CREATE TABLE IF NOT EXISTS chatwoot_outbox (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              idempotency_key TEXT NOT NULL,
              event TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              state TEXT NOT NULL DEFAULT 'pending',
              attempt_count INTEGER NOT NULL DEFAULT 0,
              next_attempt_at INTEGER,
              claim_token TEXT,
              claim_until INTEGER,
              last_error TEXT,
              enqueued_at INTEGER NOT NULL,
              delivered_at INTEGER,
              updated_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_outbox_key
              ON chatwoot_outbox(brand_id, idempotency_key);
            CREATE INDEX IF NOT EXISTS idx_chatwoot_outbox_due
              ON chatwoot_outbox(brand_id, state, next_attempt_at);
            CREATE TABLE IF NOT EXISTS chatwoot_inbound (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              delivery_key TEXT NOT NULL,
              event TEXT,
              conversation_id INTEGER,
              chatwoot_message_id INTEGER,
              state TEXT NOT NULL DEFAULT 'received',
              detail TEXT,
              body_json TEXT,
              received_at INTEGER NOT NULL,
              processed_at INTEGER
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_inbound_delivery
              ON chatwoot_inbound(brand_id, delivery_key);
          `);
        },
      },
      {
        // #504 depth: sync settings, per-mapping sync state (the loop
        // prevention ledger for labels/assignment/status), inbound media
        // staging (bytes live only until the mirror delivers or expires),
        // and the sync audit trail.
        version: 2,
        name: 'chatwoot-depth-sync',
        up: (database) => {
          database.run(`
            ALTER TABLE chatwoot_settings ADD COLUMN default_agent_id INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE chatwoot_settings ADD COLUMN agent_map_json TEXT NOT NULL DEFAULT '{}';
            ALTER TABLE chatwoot_settings ADD COLUMN media_mirror INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_settings ADD COLUMN labels_sync INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_settings ADD COLUMN assignment_sync INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_settings ADD COLUMN status_sync INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_mappings ADD COLUMN labels_json TEXT;
            ALTER TABLE chatwoot_mappings ADD COLUMN labels_origin TEXT;
            ALTER TABLE chatwoot_mappings ADD COLUMN assignee_local TEXT;
            ALTER TABLE chatwoot_mappings ADD COLUMN assignee_origin TEXT;
            ALTER TABLE chatwoot_mappings ADD COLUMN status_origin TEXT;
            CREATE TABLE IF NOT EXISTS chatwoot_media_stage (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              wa_message_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              mime_type TEXT NOT NULL,
              file_name TEXT NOT NULL,
              bytes BLOB NOT NULL,
              byte_size INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              expires_at INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chatwoot_media_stage_message
              ON chatwoot_media_stage(brand_id, wa_message_id);
            CREATE INDEX IF NOT EXISTS idx_chatwoot_media_stage_chat
              ON chatwoot_media_stage(brand_id, chat_id);
            CREATE TABLE IF NOT EXISTS chatwoot_sync_audit (
              id TEXT PRIMARY KEY,
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              origin TEXT NOT NULL,
              detail TEXT NOT NULL,
              created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_chatwoot_sync_audit_recent
              ON chatwoot_sync_audit(brand_id, created_at DESC);
          `);
        },
      },
      {
        // #504 final: multi-inbox routing + group/LID/snooze toggles on
        // settings; per-mapping inbox custody and snooze expiry.
        version: 3,
        name: 'chatwoot-final-remainders',
        up: (database) => {
          database.run(`
            ALTER TABLE chatwoot_settings ADD COLUMN inbox_routes_json TEXT NOT NULL DEFAULT '[]';
            ALTER TABLE chatwoot_settings ADD COLUMN group_mirror INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE chatwoot_settings ADD COLUMN lid_mirror INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_settings ADD COLUMN snooze_sync INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE chatwoot_mappings ADD COLUMN inbox_id INTEGER;
            ALTER TABLE chatwoot_mappings ADD COLUMN snooze_until INTEGER;
            CREATE INDEX IF NOT EXISTS idx_chatwoot_mappings_snooze
              ON chatwoot_mappings(brand_id, snooze_until);
          `);
        },
      },
      {
        // #504 remainder: live-location mirror sessions — sequence
        // ordering, the bounded update rate, and end-of-live settlement
        // survive restarts instead of resetting per process.
        version: 4,
        name: 'chatwoot-live-sessions',
        up: (database) => {
          database.run(`
            CREATE TABLE IF NOT EXISTS chatwoot_live_sessions (
              brand_id TEXT NOT NULL,
              chat_id TEXT NOT NULL,
              sender_id TEXT NOT NULL,
              sender_name TEXT,
              anchor_wa_message_id TEXT NOT NULL,
              last_sequence INTEGER NOT NULL,
              mirrored_latitude REAL NOT NULL,
              mirrored_longitude REAL NOT NULL,
              last_latitude REAL NOT NULL,
              last_longitude REAL NOT NULL,
              last_mirrored_at INTEGER NOT NULL,
              last_update_at INTEGER NOT NULL,
              started_at INTEGER NOT NULL,
              expires_at INTEGER,
              ended_at INTEGER,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY(brand_id, chat_id, sender_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chatwoot_live_sessions_due
              ON chatwoot_live_sessions(brand_id, ended_at, expires_at);
          `);
        },
      },
      {
        // #504 remainder: owner live shares mirror as outgoing sessions
        // beside the incoming customer ones; direction survives restarts
        // so the settlement sweep renders the right side.
        version: 5,
        name: 'chatwoot-live-session-direction',
        up: (database) => {
          addColumnIfMissing(database, 'chatwoot_live_sessions', 'direction', "direction TEXT NOT NULL DEFAULT 'incoming'");
        },
      },
    ]);
  }

  // --- Settings + bridge state ---

  getSettings(): ChatwootSettings {
    const row = this.db
      .query<{ enabled: number; base_url: string; account_id: number; inbox_id: number; default_agent_id: number; agent_map_json: string; media_mirror: number; labels_sync: number; assignment_sync: number; status_sync: number; inbox_routes_json: string; group_mirror: number; lid_mirror: number; snooze_sync: number }, [string]>(
        'SELECT enabled, base_url, account_id, inbox_id, default_agent_id, agent_map_json, media_mirror, labels_sync, assignment_sync, status_sync, inbox_routes_json, group_mirror, lid_mirror, snooze_sync FROM chatwoot_settings WHERE brand_id = ? LIMIT 1',
      )
      .get(this.brandId);
    if (!row) return { ...DEFAULT_CHATWOOT_SETTINGS, agentMap: {}, inboxRoutes: [] };
    let agentMap: Record<string, number> = {};
    try {
      const parsed: unknown = JSON.parse(row.agent_map_json);
      if (isRecord(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'number' && Number.isInteger(value)) agentMap[key] = value;
        }
      }
    } catch { agentMap = {}; }
    return {
      enabled: row.enabled === 1, baseUrl: row.base_url, accountId: row.account_id, inboxId: row.inbox_id,
      defaultAgentId: row.default_agent_id, agentMap,
      mediaMirror: row.media_mirror === 1, labelsSync: row.labels_sync === 1,
      assignmentSync: row.assignment_sync === 1, statusSync: row.status_sync === 1,
      inboxRoutes: parseInboxRoutes(row.inbox_routes_json),
      groupMirror: row.group_mirror === 1, lidMirror: row.lid_mirror === 1, snoozeSync: row.snooze_sync === 1,
    };
  }

  saveSettings(input: ChatwootSettingsInput, now = Date.now()): ChatwootSettings {
    const settings = withChatwootDefaults(input);
    this.db
      .query(
        `INSERT INTO chatwoot_settings(brand_id, enabled, base_url, account_id, inbox_id, default_agent_id, agent_map_json, media_mirror, labels_sync, assignment_sync, status_sync, inbox_routes_json, group_mirror, lid_mirror, snooze_sync, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id) DO UPDATE SET enabled = excluded.enabled, base_url = excluded.base_url,
           account_id = excluded.account_id, inbox_id = excluded.inbox_id, default_agent_id = excluded.default_agent_id,
           agent_map_json = excluded.agent_map_json, media_mirror = excluded.media_mirror, labels_sync = excluded.labels_sync,
           assignment_sync = excluded.assignment_sync, status_sync = excluded.status_sync,
           inbox_routes_json = excluded.inbox_routes_json, group_mirror = excluded.group_mirror,
           lid_mirror = excluded.lid_mirror, snooze_sync = excluded.snooze_sync, updated_at = excluded.updated_at`,
      )
      .run(this.brandId, settings.enabled ? 1 : 0, settings.baseUrl, settings.accountId, settings.inboxId,
        settings.defaultAgentId, JSON.stringify(settings.agentMap),
        settings.mediaMirror ? 1 : 0, settings.labelsSync ? 1 : 0, settings.assignmentSync ? 1 : 0, settings.statusSync ? 1 : 0,
        JSON.stringify(settings.inboxRoutes), settings.groupMirror ? 1 : 0, settings.lidMirror ? 1 : 0, settings.snoozeSync ? 1 : 0, now);
    // A settings change is the operator fixing the bridge: clear an auth pause.
    this.setPaused(undefined, now);
    return this.getSettings();
  }

  getState(): ChatwootBridgeState {
    const row = this.db
      .query<{ paused_reason: string | null; paused_at: number | null; last_error: string | null; last_sync_at: number | null; bot_sender_id: number | null }, [string]>(
        'SELECT paused_reason, paused_at, last_error, last_sync_at, bot_sender_id FROM chatwoot_bridge_state WHERE brand_id = ? LIMIT 1',
      )
      .get(this.brandId);
    if (!row) return {};
    return {
      pausedReason: row.paused_reason ?? undefined,
      pausedAt: row.paused_at ?? undefined,
      lastError: row.last_error ?? undefined,
      lastSyncAt: row.last_sync_at ?? undefined,
      botSenderId: row.bot_sender_id ?? undefined,
    };
  }

  private upsertState(now: number): void {
    this.db
      .query(
        `INSERT INTO chatwoot_bridge_state(brand_id, updated_at) VALUES(?, ?)
         ON CONFLICT(brand_id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(this.brandId, now);
  }

  setPaused(reason: string | undefined, now = Date.now(), lastError?: string): void {
    this.upsertState(now);
    this.db
      .query('UPDATE chatwoot_bridge_state SET paused_reason = ?, paused_at = ?, last_error = ?, updated_at = ? WHERE brand_id = ?')
      .run(reason ?? null, reason ? now : null, lastError ?? null, now, this.brandId);
  }

  recordError(error: string, now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET last_error = ?, updated_at = ? WHERE brand_id = ?').run(error.slice(0, 500), now, this.brandId);
  }

  markSynced(now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET last_sync_at = ?, updated_at = ? WHERE brand_id = ?').run(now, now, this.brandId);
  }

  setBotSenderId(senderId: number, now = Date.now()): void {
    this.upsertState(now);
    this.db.query('UPDATE chatwoot_bridge_state SET bot_sender_id = ?, updated_at = ? WHERE brand_id = ?').run(senderId, now, this.brandId);
  }

  // --- Identity mapping ---

  getMapping(chatId: string): ChatwootMapping | undefined {
    const row = this.db
      .query<{ chat_id: string; contact_id: number | null; conversation_id: number | null; inbox_id: number | null; snooze_until: number | null; last_status: string | null; labels_json: string | null; labels_origin: string | null; assignee_local: string | null; assignee_origin: string | null; status_origin: string | null; created_at: number; updated_at: number }, [string, string]>(
        'SELECT chat_id, contact_id, conversation_id, inbox_id, snooze_until, last_status, labels_json, labels_origin, assignee_local, assignee_origin, status_origin, created_at, updated_at FROM chatwoot_mappings WHERE brand_id = ? AND chat_id = ? LIMIT 1',
      )
      .get(this.brandId, chatId);
    if (!row) return undefined;
    let labels: string[] | undefined;
    if (row.labels_json) {
      try {
        const parsed: unknown = JSON.parse(row.labels_json);
        if (Array.isArray(parsed)) labels = parsed.filter((item): item is string => typeof item === 'string');
      } catch { labels = undefined; }
    }
    const origin = syncOrigin;
    return {
      chatId: row.chat_id,
      contactId: row.contact_id ?? undefined,
      conversationId: row.conversation_id ?? undefined,
      inboxId: row.inbox_id ?? undefined,
      snoozeUntil: row.snooze_until ?? undefined,
      lastStatus: row.last_status ?? undefined,
      labels,
      labelsOrigin: origin(row.labels_origin),
      // assignee_origin doubles as the "synced at least once" marker: before
      // any sync, assigneeLocal stays undefined rather than claiming unassigned.
      assigneeLocal: row.assignee_origin ? (row.assignee_local ?? null) : undefined,
      assigneeOrigin: origin(row.assignee_origin),
      statusOrigin: origin(row.status_origin),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getMappingByConversation(conversationId: number): ChatwootMapping | undefined {
    const row = this.db
      .query<{ chat_id: string }, [string, number]>(
        'SELECT chat_id FROM chatwoot_mappings WHERE brand_id = ? AND conversation_id = ? LIMIT 1',
      )
      .get(this.brandId, conversationId);
    return row ? this.getMapping(row.chat_id) : undefined;
  }

  upsertMapping(
    chatId: string,
    patch: {
      contactId?: number; conversationId?: number; lastStatus?: string;
      inboxId?: number;
      /** null clears the snooze; undefined leaves it untouched. */
      snoozeUntil?: number | null;
      labels?: string[]; labelsOrigin?: 'whatsapp' | 'chatwoot';
      assigneeLocal?: string | null; assigneeOrigin?: 'whatsapp' | 'chatwoot';
      statusOrigin?: 'whatsapp' | 'chatwoot';
    },
    now = Date.now(),
  ): ChatwootMapping {
    this.db
      .query(
        `INSERT INTO chatwoot_mappings(brand_id, chat_id, contact_id, conversation_id, inbox_id, snooze_until, last_status, labels_json, labels_origin, assignee_local, assignee_origin, status_origin, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, chat_id) DO UPDATE SET
           contact_id = COALESCE(excluded.contact_id, chatwoot_mappings.contact_id),
           conversation_id = COALESCE(excluded.conversation_id, chatwoot_mappings.conversation_id),
           inbox_id = COALESCE(excluded.inbox_id, chatwoot_mappings.inbox_id),
           snooze_until = CASE WHEN ? THEN excluded.snooze_until ELSE chatwoot_mappings.snooze_until END,
           last_status = COALESCE(excluded.last_status, chatwoot_mappings.last_status),
           labels_json = COALESCE(excluded.labels_json, chatwoot_mappings.labels_json),
           labels_origin = COALESCE(excluded.labels_origin, chatwoot_mappings.labels_origin),
           assignee_local = CASE WHEN excluded.assignee_origin IS NOT NULL THEN excluded.assignee_local ELSE chatwoot_mappings.assignee_local END,
           assignee_origin = COALESCE(excluded.assignee_origin, chatwoot_mappings.assignee_origin),
           status_origin = COALESCE(excluded.status_origin, chatwoot_mappings.status_origin),
           updated_at = excluded.updated_at`,
      )
      .run(this.brandId, chatId, patch.contactId ?? null, patch.conversationId ?? null,
        patch.inboxId ?? null, patch.snoozeUntil ?? null, patch.lastStatus ?? null,
        patch.labels ? JSON.stringify(patch.labels) : null, patch.labelsOrigin ?? null,
        patch.assigneeLocal ?? null, patch.assigneeOrigin ?? null, patch.statusOrigin ?? null, now, now,
        patch.snoozeUntil !== undefined ? 1 : 0);
    const mapping = this.getMapping(chatId);
    if (!mapping) throw new Error('Chatwoot mapping upsert failed');
    return mapping;
  }

  /** #504 final: mappings whose Chatwoot snooze has expired, oldest first. */
  listDueSnoozes(now = Date.now(), limit = 20): ChatwootMapping[] {
    const rows = this.db
      .query<{ chat_id: string }, [string, number, number]>(
        `SELECT chat_id FROM chatwoot_mappings
         WHERE brand_id = ? AND snooze_until IS NOT NULL AND snooze_until <= ?
         ORDER BY snooze_until ASC LIMIT ?`,
      )
      .all(this.brandId, now, Math.min(Math.max(1, limit), 100));
    const out: ChatwootMapping[] = [];
    for (const row of rows) {
      const mapping = this.getMapping(row.chat_id);
      if (mapping) out.push(mapping);
    }
    return out;
  }

  clearConversation(chatId: string, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_mappings SET conversation_id = NULL, inbox_id = NULL, snooze_until = NULL, last_status = NULL, updated_at = ? WHERE brand_id = ? AND chat_id = ?')
      .run(now, this.brandId, chatId);
  }

  // --- Message mapping (loop-prevention ledger) ---

  recordMessageMapping(waMessageId: string, chatwootMessageId: number, chatId: string, origin: 'mirror' | 'chatwoot', now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO chatwoot_message_map(brand_id, wa_message_id, chatwoot_message_id, chat_id, origin, created_at)
         VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(brand_id, wa_message_id) DO NOTHING`,
      )
      .run(this.brandId, waMessageId, chatwootMessageId, chatId, origin, now);
  }

  findByWaMessageId(waMessageId: string): ChatwootMessageMapping | undefined {
    const row = this.db
      .query<{ wa_message_id: string; chatwoot_message_id: number; chat_id: string; origin: string; created_at: number }, [string, string]>(
        'SELECT wa_message_id, chatwoot_message_id, chat_id, origin, created_at FROM chatwoot_message_map WHERE brand_id = ? AND wa_message_id = ? LIMIT 1',
      )
      .get(this.brandId, waMessageId);
    if (!row) return undefined;
    return { waMessageId: row.wa_message_id, chatwootMessageId: row.chatwoot_message_id, chatId: row.chat_id, origin: row.origin === 'chatwoot' ? 'chatwoot' : 'mirror', createdAt: row.created_at };
  }

  findByChatwootMessageId(chatwootMessageId: number): ChatwootMessageMapping | undefined {
    const row = this.db
      .query<{ wa_message_id: string }, [string, number]>(
        'SELECT wa_message_id FROM chatwoot_message_map WHERE brand_id = ? AND chatwoot_message_id = ? LIMIT 1',
      )
      .get(this.brandId, chatwootMessageId);
    return row ? this.findByWaMessageId(row.wa_message_id) : undefined;
  }

  // --- Live-location mirror sessions (#504 remainder) ---

  getLiveSession(chatId: string, senderId: string): ChatwootLiveSession | undefined {
    const row = this.db
      .query<{
        chat_id: string; sender_id: string; direction: string; sender_name: string | null; anchor_wa_message_id: string; last_sequence: number;
        mirrored_latitude: number; mirrored_longitude: number; last_latitude: number; last_longitude: number;
        last_mirrored_at: number; last_update_at: number; started_at: number;
        expires_at: number | null; ended_at: number | null;
      }, [string, string, string]>(
        `SELECT chat_id, sender_id, direction, sender_name, anchor_wa_message_id, last_sequence, mirrored_latitude, mirrored_longitude,
                last_latitude, last_longitude, last_mirrored_at, last_update_at, started_at, expires_at, ended_at
         FROM chatwoot_live_sessions WHERE brand_id = ? AND chat_id = ? AND sender_id = ? LIMIT 1`,
      )
      .get(this.brandId, chatId, senderId);
    if (!row) return undefined;
    return {
      chatId: row.chat_id, senderId: row.sender_id,
      direction: row.direction === 'outgoing' ? 'outgoing' : 'incoming',
      ...(row.sender_name ? { senderName: row.sender_name } : {}),
      anchorWaMessageId: row.anchor_wa_message_id,
      lastSequence: row.last_sequence,
      mirroredLatitude: row.mirrored_latitude, mirroredLongitude: row.mirrored_longitude,
      lastLatitude: row.last_latitude, lastLongitude: row.last_longitude,
      lastMirroredAt: row.last_mirrored_at, lastUpdateAt: row.last_update_at, startedAt: row.started_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    };
  }

  upsertLiveSession(session: ChatwootLiveSession, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO chatwoot_live_sessions(brand_id, chat_id, sender_id, direction, sender_name, anchor_wa_message_id, last_sequence,
           mirrored_latitude, mirrored_longitude, last_latitude, last_longitude, last_mirrored_at, last_update_at,
           started_at, expires_at, ended_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(brand_id, chat_id, sender_id) DO UPDATE SET
           direction = excluded.direction,
           sender_name = COALESCE(excluded.sender_name, chatwoot_live_sessions.sender_name),
           anchor_wa_message_id = excluded.anchor_wa_message_id,
           last_sequence = excluded.last_sequence,
           mirrored_latitude = excluded.mirrored_latitude,
           mirrored_longitude = excluded.mirrored_longitude,
           last_latitude = excluded.last_latitude,
           last_longitude = excluded.last_longitude,
           last_mirrored_at = excluded.last_mirrored_at,
           last_update_at = excluded.last_update_at,
           started_at = excluded.started_at,
           expires_at = excluded.expires_at,
           ended_at = excluded.ended_at,
           updated_at = excluded.updated_at`,
      )
      .run(this.brandId, session.chatId, session.senderId, session.direction, session.senderName ?? null, session.anchorWaMessageId, session.lastSequence,
        session.mirroredLatitude, session.mirroredLongitude, session.lastLatitude, session.lastLongitude,
        session.lastMirroredAt, session.lastUpdateAt, session.startedAt,
        session.expiresAt ?? null, session.endedAt ?? null, now);
  }

  /**
   * Active sessions due for settlement: the sharing window elapsed, or
   * no update arrived inside the inactivity bound (the sender stopped
   * without a final update reaching us).
   */
  listExpirableLiveSessions(now: number, inactiveBefore: number, limit = 20): ChatwootLiveSession[] {
    const rows = this.db
      .query<{ chat_id: string; sender_id: string }, [string, number, number, number]>(
        `SELECT chat_id, sender_id FROM chatwoot_live_sessions
         WHERE brand_id = ? AND ended_at IS NULL
           AND ((expires_at IS NOT NULL AND expires_at <= ?) OR last_update_at <= ?)
         ORDER BY last_update_at ASC LIMIT ?`,
      )
      .all(this.brandId, now, inactiveBefore, limit);
    return rows.flatMap((row) => {
      const session = this.getLiveSession(row.chat_id, row.sender_id);
      return session ? [session] : [];
    });
  }

  // --- Inbound media staging (#504 depth) ---

  /**
   * Stage inbound media bytes for the mirror drain. Bytes exist only until
   * the mirror delivers, dead-letters, or the TTL sweep expires them — the
   * stage is a hand-off buffer, never a media archive.
   */
  stageMedia(input: { chatId: string; waMessageId: string; kind: string; mimeType: string; fileName: string; bytes: Uint8Array }, now = Date.now()): boolean {
    const res = this.db
      .query(
        `INSERT INTO chatwoot_media_stage(id, brand_id, chat_id, wa_message_id, kind, mime_type, file_name, bytes, byte_size, created_at, expires_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(brand_id, wa_message_id) DO NOTHING`,
      )
      .run(randomUUID(), this.brandId, input.chatId, input.waMessageId, input.kind, input.mimeType,
        input.fileName.slice(0, 200), input.bytes, input.bytes.byteLength, now, now + MEDIA_STAGE_TTL_MS);
    return res.changes > 0;
  }

  getStagedMedia(waMessageId: string): ChatwootStagedMedia | undefined {
    const row = this.db
      .query<{ id: string; chat_id: string; wa_message_id: string; kind: string; mime_type: string; file_name: string; bytes: Uint8Array; created_at: number; expires_at: number }, [string, string]>(
        'SELECT id, chat_id, wa_message_id, kind, mime_type, file_name, bytes, created_at, expires_at FROM chatwoot_media_stage WHERE brand_id = ? AND wa_message_id = ? LIMIT 1',
      )
      .get(this.brandId, waMessageId);
    if (!row) return undefined;
    return {
      id: row.id, chatId: row.chat_id, waMessageId: row.wa_message_id, kind: row.kind,
      mimeType: row.mime_type, fileName: row.file_name, bytes: row.bytes,
      createdAt: row.created_at, expiresAt: row.expires_at,
    };
  }

  deleteStagedMedia(id: string): void {
    this.db.query('DELETE FROM chatwoot_media_stage WHERE brand_id = ? AND id = ?').run(this.brandId, id);
  }

  expireStagedMedia(now = Date.now()): number {
    const res = this.db
      .query('DELETE FROM chatwoot_media_stage WHERE brand_id = ? AND expires_at <= ?')
      .run(this.brandId, now);
    return res.changes;
  }

  // --- Sync audit (#504 depth) ---

  recordAudit(input: { chatId: string; kind: ChatwootSyncAudit['kind']; origin: 'whatsapp' | 'chatwoot'; detail: string }, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO chatwoot_sync_audit(id, brand_id, chat_id, kind, origin, detail, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), this.brandId, input.chatId, input.kind, input.origin, input.detail.slice(0, 300), now);
  }

  listAudit(limit = 50): ChatwootSyncAudit[] {
    const rows = this.db
      .query<{ id: string; chat_id: string; kind: string; origin: string; detail: string; created_at: number }, [string, number]>(
        'SELECT id, chat_id, kind, origin, detail, created_at FROM chatwoot_sync_audit WHERE brand_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 200));
    return rows.map((row) => ({
      id: row.id, chatId: row.chat_id,
      kind: row.kind === 'assignment' || row.kind === 'status' || row.kind === 'media'
        || row.kind === 'reaction' || row.kind === 'template' || row.kind === 'snooze' || row.kind === 'route' || row.kind === 'location'
        || row.kind === 'contact' || row.kind === 'live-location'
        ? row.kind : 'labels',
      origin: row.origin === 'chatwoot' ? 'chatwoot' : 'whatsapp',
      detail: row.detail, createdAt: row.created_at,
    }));
  }

  syncCounts(): ChatwootSyncCounts {
    const rows = this.db
      .query<{ kind: string; detail: string; origin: string; n: number }, [string]>(
        'SELECT kind, detail, origin, COUNT(*) AS n FROM chatwoot_sync_audit WHERE brand_id = ? GROUP BY kind, detail, origin',
      )
      .all(this.brandId);
    const counts: ChatwootSyncCounts = {
      labelsSynced: 0, assignmentsSynced: 0, statusSynced: 0, mediaMirrored: 0, mediaFailed: 0, unmappedAssignments: 0,
      reactionsMirrored: 0, reactionRemovalsMirrored: 0, locationsMirrored: 0,
      inboundLocationsMirrored: 0, inboundLocationsBlocked: 0,
      inboundContactCardsMirrored: 0, inboundContactCardsBlocked: 0,
      liveUpdatesMirrored: 0, liveLocationsEnded: 0, liveUpdatesCoalesced: 0, liveUpdatesStale: 0, inboundLiveBlocked: 0,
      templatesMirrored: 0, snoozesExpired: 0,
    };
    for (const row of rows) {
      if (row.kind === 'labels' && row.detail.startsWith('applied')) counts.labelsSynced += row.n;
      else if (row.kind === 'assignment' && row.detail.startsWith('applied')) counts.assignmentsSynced += row.n;
      else if (row.kind === 'assignment' && row.detail.startsWith('unmapped')) counts.unmappedAssignments += row.n;
      else if (row.kind === 'status' && row.detail.startsWith('applied')) counts.statusSynced += row.n;
      else if (row.kind === 'media' && row.detail.startsWith('mirrored')) counts.mediaMirrored += row.n;
      else if (row.kind === 'media' && (row.detail.startsWith('failed') || row.detail.startsWith('unavailable') || row.detail.startsWith('unsupported') || row.detail.startsWith('blocked'))) counts.mediaFailed += row.n;
      else if (row.kind === 'reaction' && row.detail === 'mirrored:reaction_removed') counts.reactionRemovalsMirrored += row.n;
      else if (row.kind === 'reaction' && row.detail.startsWith('mirrored')) counts.reactionsMirrored += row.n;
      else if (row.kind === 'location' && row.detail === 'mirrored:inbound_location') counts.inboundLocationsMirrored += row.n;
      else if (row.kind === 'location' && row.origin === 'whatsapp' && row.detail === 'blocked:invalid_location') counts.inboundLocationsBlocked += row.n;
      else if (row.kind === 'location' && row.detail === 'mirrored:location') counts.locationsMirrored += row.n;
      else if (row.kind === 'contact' && row.detail === 'mirrored:inbound_contact_card') counts.inboundContactCardsMirrored += row.n;
      else if (row.kind === 'contact' && row.origin === 'whatsapp' && row.detail === 'blocked:invalid_contact_card') counts.inboundContactCardsBlocked += row.n;
      else if (row.kind === 'live-location' && (row.detail === 'mirrored:live_end' || row.detail === 'mirrored:live_sent_end')) { counts.liveUpdatesMirrored += row.n; counts.liveLocationsEnded += row.n; }
      else if (row.kind === 'live-location' && row.detail.startsWith('mirrored:live_')) counts.liveUpdatesMirrored += row.n;
      else if (row.kind === 'live-location' && row.detail === 'coalesced:live_update') counts.liveUpdatesCoalesced += row.n;
      else if (row.kind === 'live-location' && row.detail === 'stale:live_update') counts.liveUpdatesStale += row.n;
      else if (row.kind === 'live-location' && row.origin === 'whatsapp' && row.detail === 'blocked:invalid_live_location') counts.inboundLiveBlocked += row.n;
      else if (row.kind === 'template' && row.detail.startsWith('mirrored')) counts.templatesMirrored += row.n;
      else if (row.kind === 'snooze' && row.detail === 'snooze_expired') counts.snoozesExpired += row.n;
    }
    return counts;
  }

  // --- Mirror outbox ---

  /** Durable enqueue; returns false when the idempotency key already exists. */
  enqueueOutbox(input: { idempotencyKey: string; event: string; chatId: string; payload: Record<string, unknown> }, now = Date.now()): boolean {
    const res = this.db
      .query(
        `INSERT INTO chatwoot_outbox(id, brand_id, idempotency_key, event, chat_id, payload_json, state, attempt_count, next_attempt_at, enqueued_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT(brand_id, idempotency_key) DO NOTHING`,
      )
      .run(randomUUID(), this.brandId, input.idempotencyKey, input.event, input.chatId, JSON.stringify(input.payload), now, now, now);
    return res.changes > 0;
  }

  private toDelivery(row: Record<string, unknown>): ChatwootDelivery {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      event: String(row.event),
      chatId: String(row.chat_id),
      payload: parsePayload(row.payload_json),
      state: row.state === 'failed' || row.state === 'delivered' || row.state === 'dead' ? row.state : 'pending',
      attemptCount: Number(row.attempt_count ?? 0),
      nextAttemptAt: row.next_attempt_at !== null && row.next_attempt_at !== undefined ? Number(row.next_attempt_at) : undefined,
      claimToken: typeof row.claim_token === 'string' ? row.claim_token : undefined,
      lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
      enqueuedAt: Number(row.enqueued_at ?? row.updated_at ?? 0),
      deliveredAt: row.delivered_at !== null && row.delivered_at !== undefined ? Number(row.delivered_at) : undefined,
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  /**
   * Claim the oldest due row under a lease; the attempt counts at claim
   * time (#453 discipline). Per-chat FIFO: a row is claimable only when
   * no earlier undelivered row for the same chat is still in flight, so
   * a retrying message can never be overtaken by its successor in the
   * mirrored transcript. Dead rows do not block the chat.
   */
  claimDue(now = Date.now()): ChatwootDelivery | null {
    const token = randomUUID();
    this.db
      .query(
        `UPDATE chatwoot_outbox
         SET claim_token = ?, claim_until = ?, attempt_count = attempt_count + 1, updated_at = ?
         WHERE id IN (
           SELECT d.id FROM chatwoot_outbox d
           WHERE d.brand_id = ? AND d.state IN ('pending', 'failed')
             AND d.next_attempt_at <= ? AND d.attempt_count < ?
             AND d.enqueued_at >= ?
             AND (d.claim_until IS NULL OR d.claim_until < ?)
             AND NOT EXISTS (
               SELECT 1 FROM chatwoot_outbox earlier
               WHERE earlier.brand_id = d.brand_id AND earlier.chat_id = d.chat_id
                 AND earlier.state IN ('pending', 'failed')
                 AND (earlier.enqueued_at < d.enqueued_at
                   OR (earlier.enqueued_at = d.enqueued_at AND earlier.id < d.id))
             )
           ORDER BY d.next_attempt_at ASC, d.id ASC LIMIT 1
         )`,
      )
      .run(token, now + WEBHOOK_CLAIM_LEASE_MS, now, this.brandId, now, WEBHOOK_MAX_ATTEMPTS, now - WEBHOOK_MAX_QUEUE_AGE_MS, now);
    const row = this.db
      .query<Record<string, unknown>, [string, string]>(
        'SELECT * FROM chatwoot_outbox WHERE brand_id = ? AND claim_token = ? ORDER BY next_attempt_at ASC LIMIT 1',
      )
      .get(this.brandId, token);
    return row ? this.toDelivery(row) : null;
  }

  settleDelivered(id: string, claimToken: string, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'delivered', next_attempt_at = NULL, claim_token = NULL, claim_until = NULL,
           last_error = NULL, delivered_at = ?, updated_at = ?
         WHERE brand_id = ? AND id = ? AND claim_token = ?`,
      )
      .run(now, now, this.brandId, id, claimToken);
    return res.changes > 0;
  }

  settleFailed(id: string, claimToken: string, input: { state: 'failed' | 'dead'; nextAttemptAt?: number; error: string }, now = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = ?, next_attempt_at = ?, claim_token = NULL, claim_until = NULL,
           last_error = ?, updated_at = ?
         WHERE brand_id = ? AND id = ? AND claim_token = ?`,
      )
      .run(input.state, input.nextAttemptAt ?? null, input.error.slice(0, 500), now, this.brandId, id, claimToken);
    return res.changes > 0;
  }

  /** Release a claim without settling (bridge paused mid-sweep). */
  releaseClaim(id: string, claimToken: string, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_outbox SET claim_token = NULL, claim_until = NULL, next_attempt_at = ?, updated_at = ? WHERE brand_id = ? AND id = ? AND claim_token = ?')
      .run(now, now, this.brandId, id, claimToken);
  }

  expireStale(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'dead', next_attempt_at = NULL, claim_token = NULL, claim_until = NULL,
           last_error = CASE WHEN attempt_count >= ? THEN 'Retry attempts were exhausted before delivery could be confirmed' ELSE 'Queued for over 24h without delivery' END,
           updated_at = ?
         WHERE brand_id = ? AND state IN ('pending', 'failed')
           AND (enqueued_at < ? OR attempt_count >= ?)
           AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(WEBHOOK_MAX_ATTEMPTS, now, this.brandId, now - WEBHOOK_MAX_QUEUE_AGE_MS, WEBHOOK_MAX_ATTEMPTS, now);
    return res.changes;
  }

  health(now = Date.now()): ChatwootHealth {
    const counts = this.db
      .query<{ state: string; n: number }, [string]>(
        'SELECT state, COUNT(*) AS n FROM chatwoot_outbox WHERE brand_id = ? GROUP BY state',
      )
      .all(this.brandId);
    const byState = new Map(counts.map((c) => [c.state, c.n]));
    const mappings = this.db
      .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM chatwoot_mappings WHERE brand_id = ?')
      .get(this.brandId)?.n ?? 0;
    const staged = this.db
      .query<{ n: number; bytes: number }, [string]>(
        'SELECT COUNT(*) AS n, COALESCE(SUM(byte_size), 0) AS bytes FROM chatwoot_media_stage WHERE brand_id = ?',
      )
      .get(this.brandId) ?? { n: 0, bytes: 0 };
    const snoozes = this.db
      .query<{ snoozed: number; overdue: number }, [number, string]>(
        `SELECT COUNT(*) AS snoozed,
           SUM(CASE WHEN snooze_until <= ? THEN 1 ELSE 0 END) AS overdue
         FROM chatwoot_mappings WHERE brand_id = ? AND snooze_until IS NOT NULL`,
      )
      .get(now, this.brandId) ?? { snoozed: 0, overdue: 0 };
    const state = this.getState();
    return {
      pending: byState.get('pending') ?? 0,
      failed: byState.get('failed') ?? 0,
      dead: byState.get('dead') ?? 0,
      delivered: byState.get('delivered') ?? 0,
      mappings,
      stagedMedia: staged.n,
      stagedMediaBytes: staged.bytes,
      snoozed: snoozes.snoozed,
      overdueSnoozes: snoozes.overdue ?? 0,
      lastSyncAt: state.lastSyncAt,
      pausedReason: state.pausedReason,
      lastError: state.lastError,
    };
  }

  listDeliveries(limit = 50): ChatwootDelivery[] {
    const rows = this.db
      .query<Record<string, unknown>, [string, number]>(
        'SELECT * FROM chatwoot_outbox WHERE brand_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
      )
      .all(this.brandId, Math.min(Math.max(1, limit), 200));
    return rows.map((r) => this.toDelivery(r));
  }

  getDelivery(id: string): ChatwootDelivery | undefined {
    const row = this.db
      .query<Record<string, unknown>, [string, string]>('SELECT * FROM chatwoot_outbox WHERE brand_id = ? AND id = ? LIMIT 1')
      .get(this.brandId, id);
    return row ? this.toDelivery(row) : undefined;
  }

  /** Fresh attempt chain under the same delivery id (idempotency key unchanged). */
  redrive(id: string, now = Date.now()): ChatwootDelivery | null {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'pending', attempt_count = 0, next_attempt_at = ?, claim_token = NULL,
           claim_until = NULL, enqueued_at = ?, delivered_at = NULL, last_error = NULL, updated_at = ?
         WHERE brand_id = ? AND id = ? AND state IN ('dead', 'failed') AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(now, now, now, this.brandId, id, now);
    if (res.changes === 0) return null;
    return this.getDelivery(id) ?? null;
  }

  redriveAllDead(now = Date.now()): number {
    const res = this.db
      .query(
        `UPDATE chatwoot_outbox SET state = 'pending', attempt_count = 0, next_attempt_at = ?, claim_token = NULL,
           claim_until = NULL, enqueued_at = ?, delivered_at = NULL, last_error = NULL, updated_at = ?
         WHERE brand_id = ? AND state = 'dead' AND (claim_until IS NULL OR claim_until < ?)`,
      )
      .run(now, now, now, this.brandId, now);
    return res.changes;
  }

  // --- Inbound webhook archive ---

  /**
   * Archive-first (#468): the delivery is recorded before verification so
   * a redelivery dedupes on the delivery key. Returns the existing record
   * with `duplicate: true` when this delivery was already settled.
   */
  recordInbound(
    input: { deliveryKey: string; event?: string; conversationId?: number; chatwootMessageId?: number; bodyJson: string },
    now = Date.now(),
  ): { record: ChatwootInboundRecord; duplicate: boolean } {
    const id = randomUUID();
    const res = this.db
      .query(
        `INSERT INTO chatwoot_inbound(id, brand_id, delivery_key, event, conversation_id, chatwoot_message_id, state, body_json, received_at)
         VALUES(?, ?, ?, ?, ?, ?, 'received', ?, ?) ON CONFLICT(brand_id, delivery_key) DO NOTHING`,
      )
      .run(id, this.brandId, input.deliveryKey, input.event ?? null, input.conversationId ?? null, input.chatwootMessageId ?? null, input.bodyJson.slice(0, 65_536), now);
    const row = this.db
      .query<{ id: string; delivery_key: string; state: string; detail: string | null; received_at: number }, [string, string]>(
        'SELECT id, delivery_key, state, detail, received_at FROM chatwoot_inbound WHERE brand_id = ? AND delivery_key = ? LIMIT 1',
      )
      .get(this.brandId, input.deliveryKey);
    if (!row) throw new Error('Chatwoot inbound archive failed');
    const record: ChatwootInboundRecord = {
      id: row.id,
      deliveryKey: row.delivery_key,
      state: row.state === 'rejected' || row.state === 'processed' || row.state === 'ignored' || row.state === 'failed' ? row.state : 'received',
      detail: row.detail ?? undefined,
      receivedAt: row.received_at,
    };
    // A settled delivery (processed/ignored) dedupes; a failed one may be
    // reprocessed on redelivery (the send ledger still prevents doubles).
    const duplicate = res.changes === 0 && (record.state === 'processed' || record.state === 'ignored');
    return { record, duplicate };
  }

  settleInbound(id: string, state: Exclude<ChatwootInboundState, 'received'>, detail: string | undefined, now = Date.now()): void {
    this.db
      .query('UPDATE chatwoot_inbound SET state = ?, detail = ?, processed_at = ? WHERE brand_id = ? AND id = ?')
      .run(state, detail?.slice(0, 500) ?? null, now, this.brandId, id);
  }

  pruneInbound(now = Date.now()): number {
    const res = this.db
      .query(
        `DELETE FROM chatwoot_inbound WHERE brand_id = ? AND state IN ('processed', 'ignored', 'rejected', 'failed') AND received_at < ?`,
      )
      .run(this.brandId, now - INBOUND_RETENTION_MS);
    return res.changes;
  }
}
