/**
 * Owner live-share sessions (#504): the control state behind a live-location pin (sequence
 * discipline, send bound, expiry). Moved out of db.ts (#270) with no behavior change; SqliteStore
 * keeps its live-share methods as delegates to this store.
 */
import type { Database } from 'bun:sqlite';
import { numberColumn, optionalText, sqliteRow, textColumn } from './db-decoders';

/** #504: owner live-share control state; the anchor message carries the pin. */
export interface LiveShareSession {
  id: string;
  chatId: string;
  anchorMessageId?: string;
  state: 'active' | 'ended';
  caption?: string;
  durationSeconds: number;
  startedAt: number;
  expiresAt: number;
  endedAt?: number;
  endReason?: 'owner' | 'expired' | 'inactive' | 'superseded';
  /** Last wire sequence sent (or consumed by an uncertain send). */
  lastSequence: number;
  /** Last accepted client sequence: replays at or below it drop as stale. */
  lastClientSequence: number;
  lastLatitude: number;
  lastLongitude: number;
  /** Position of the last wire send: the moved-enough baseline. */
  lastSentLatitude: number;
  lastSentLongitude: number;
  lastSentAt: number;
  /** Last client update time, sent or coalesced: the inactivity clock. */
  lastUpdateAt: number;
  sourceKind: 'ui' | 'mcp';
  sourceId: string;
  createdAt: number;
  updatedAt: number;
}

export function createLiveShareSessionsTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS live_share_sessions (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      anchor_message_id TEXT,
      state TEXT NOT NULL,
      caption TEXT,
      duration_seconds INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER,
      end_reason TEXT,
      last_sequence INTEGER NOT NULL,
      last_client_sequence INTEGER NOT NULL,
      last_latitude REAL NOT NULL,
      last_longitude REAL NOT NULL,
      last_sent_latitude REAL NOT NULL,
      last_sent_longitude REAL NOT NULL,
      last_sent_at INTEGER NOT NULL,
      last_update_at INTEGER NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_live_share_sessions_chat ON live_share_sessions(chat_id, state);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_live_share_sessions_due ON live_share_sessions(state, expires_at);`);
}

function decodeLiveShareSession(value: unknown): LiveShareSession {
  const row = sqliteRow(value);
  const state = textColumn(row, 'state');
  const endReason = optionalText(row, 'end_reason');
  const sourceKind = textColumn(row, 'source_kind');
  if (state !== 'active' && state !== 'ended') throw new Error('Invalid live share session state');
  if (endReason !== undefined && endReason !== 'owner' && endReason !== 'expired' && endReason !== 'inactive' && endReason !== 'superseded') {
    throw new Error('Invalid live share end reason');
  }
  if (sourceKind !== 'ui' && sourceKind !== 'mcp') throw new Error('Invalid live share source kind');
  const endedAt = row.ended_at === null ? undefined : numberColumn(row, 'ended_at');
  return {
    id: textColumn(row, 'id'),
    chatId: textColumn(row, 'chat_id'),
    ...(optionalText(row, 'anchor_message_id') ? { anchorMessageId: optionalText(row, 'anchor_message_id') } : {}),
    state,
    ...(optionalText(row, 'caption') ? { caption: optionalText(row, 'caption') } : {}),
    durationSeconds: numberColumn(row, 'duration_seconds'),
    startedAt: numberColumn(row, 'started_at'),
    expiresAt: numberColumn(row, 'expires_at'),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(endReason ? { endReason } : {}),
    lastSequence: numberColumn(row, 'last_sequence'),
    lastClientSequence: numberColumn(row, 'last_client_sequence'),
    lastLatitude: numberColumn(row, 'last_latitude'),
    lastLongitude: numberColumn(row, 'last_longitude'),
    lastSentLatitude: numberColumn(row, 'last_sent_latitude'),
    lastSentLongitude: numberColumn(row, 'last_sent_longitude'),
    lastSentAt: numberColumn(row, 'last_sent_at'),
    lastUpdateAt: numberColumn(row, 'last_update_at'),
    sourceKind,
    sourceId: textColumn(row, 'source_id'),
    createdAt: numberColumn(row, 'created_at'),
    updatedAt: numberColumn(row, 'updated_at'),
  };
}

export class LiveShareSessionStore {
  constructor(private readonly db: Database) {}

  create(session: LiveShareSession): LiveShareSession {
    this.db.run(
      `INSERT INTO live_share_sessions(id, chat_id, anchor_message_id, state, caption, duration_seconds,
         started_at, expires_at, ended_at, end_reason, last_sequence, last_client_sequence,
         last_latitude, last_longitude, last_sent_latitude, last_sent_longitude, last_sent_at,
         last_update_at, source_kind, source_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        session.id, session.chatId, session.anchorMessageId ?? null, session.state,
        session.caption ?? null, session.durationSeconds, session.startedAt, session.expiresAt,
        session.endedAt ?? null, session.endReason ?? null, session.lastSequence,
        session.lastClientSequence, session.lastLatitude, session.lastLongitude,
        session.lastSentLatitude, session.lastSentLongitude, session.lastSentAt,
        session.lastUpdateAt, session.sourceKind, session.sourceId, session.createdAt, session.updatedAt,
      ],
    );
    return session;
  }

  update(session: LiveShareSession): LiveShareSession {
    this.db.run(
      `UPDATE live_share_sessions SET anchor_message_id = ?, state = ?, caption = ?, duration_seconds = ?,
         started_at = ?, expires_at = ?, ended_at = ?, end_reason = ?, last_sequence = ?,
         last_client_sequence = ?, last_latitude = ?, last_longitude = ?, last_sent_latitude = ?,
         last_sent_longitude = ?, last_sent_at = ?, last_update_at = ?, updated_at = ?
       WHERE id = ?;`,
      [
        session.anchorMessageId ?? null, session.state, session.caption ?? null, session.durationSeconds,
        session.startedAt, session.expiresAt, session.endedAt ?? null, session.endReason ?? null,
        session.lastSequence, session.lastClientSequence, session.lastLatitude, session.lastLongitude,
        session.lastSentLatitude, session.lastSentLongitude, session.lastSentAt, session.lastUpdateAt,
        session.updatedAt, session.id,
      ],
    );
    return session;
  }

  get(id: string): LiveShareSession | undefined {
    const row = this.db.query('SELECT * FROM live_share_sessions WHERE id = ? LIMIT 1;').get(id);
    return row === null ? undefined : decodeLiveShareSession(row);
  }

  getActive(chatId: string): LiveShareSession | undefined {
    const row = this.db.query(
      "SELECT * FROM live_share_sessions WHERE chat_id = ? AND state = 'active' ORDER BY created_at DESC LIMIT 1;",
    ).get(chatId);
    return row === null ? undefined : decodeLiveShareSession(row);
  }

  listActive(limit = 100): LiveShareSession[] {
    return this.db.query(
      "SELECT * FROM live_share_sessions WHERE state = 'active' ORDER BY expires_at ASC LIMIT ?;",
    ).all(limit).map(decodeLiveShareSession);
  }
}
