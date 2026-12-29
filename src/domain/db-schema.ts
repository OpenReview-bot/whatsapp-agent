import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import { buildChatSearchText, chatNameSortKey } from './chat-list-query';
import { LEGACY_EXECUTIVE_DRAFT_IDS, optionalText, textColumn } from './db-decoders';
import { ensureDraftOutcomesSchema } from './draft-outcomes';
import { createContactAgreementsTable } from './contact-agreements-store';
import { createConversationNotesTable } from './conversation-notes-store';
import { createGroupAntiForwardTable } from './group-anti-forward-store';
import { createLiveShareSessionsTable } from './live-share-store';
import { createMediaDescriptorTable } from './media-descriptor-store';
import { createConversationSlaTables } from './conversation-sla-store';
import { messageSearchBody } from './message-search';

/**
 * Connection settings, baseline schema and migrations of the memory.core database (split out of
 * db.ts for #270). SqliteStore runs migrateMemoryCore once when it opens the database.
 */

/** Sets the connection pragmas and brings memory.core to the latest schema version. */
export function migrateMemoryCore(database: Database): void {
  database.run('PRAGMA journal_mode = WAL;');
  database.run('PRAGMA synchronous = NORMAL;');
  database.run('PRAGMA busy_timeout = 5000;');
  database.run('PRAGMA temp_store = MEMORY;');
  database.run('PRAGMA cache_size = -16000;');
  runMigrations(database, 'memory.core', [
    { version: 1, name: 'baseline', up: () => createBaselineSchema(database) },
    // #308: an executive draft names its purpose and employee, so its edits teach the executive assistant.
    { version: 2, name: 'draft_executive_origin', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'executive', 'executive TEXT');
      // Executive drafts saved before the column existed are known by their ids.
      for (const [prefix, purpose] of LEGACY_EXECUTIVE_DRAFT_IDS) {
        db.query(`UPDATE drafts SET executive = json_object('purpose', ?, 'employeeChatId', chat_id)
          WHERE executive IS NULL AND substr(id, 1, ?) = ?`).run(purpose, prefix.length, prefix);
      }
    } },
    // #415: held stand-down drafts carry why they are held and when they expire.
    { version: 3, name: 'draft_hold_expiry', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'expires_at', 'expires_at INTEGER');
      addColumnIfMissing(db, 'drafts', 'hold', 'hold TEXT');
    } },
    // #419: conversation lifecycle (status + assignment + first-response measurement),
    // Existing chats start open/unassigned. Historical messages do not say
    // whether the inbound was live or the outbound was a delivered reply.
    { version: 4, name: 'conversation_lifecycle', up: (db) => {
      addColumnIfMissing(db, 'chats', 'conversation_status', "conversation_status TEXT NOT NULL DEFAULT 'open'");
      addColumnIfMissing(db, 'chats', 'assignee', 'assignee TEXT');
      addColumnIfMissing(db, 'chats', 'status_changed_at', 'status_changed_at INTEGER');
      addColumnIfMissing(db, 'chats', 'resolved_at', 'resolved_at INTEGER');
      addColumnIfMissing(db, 'chats', 'reopened_at', 'reopened_at INTEGER');
      addColumnIfMissing(db, 'chats', 'reopen_count', 'reopen_count INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'chats', 'lifecycle_version', 'lifecycle_version INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'chats', 'first_inbound_at', 'first_inbound_at INTEGER');
      addColumnIfMissing(db, 'chats', 'first_response_at', 'first_response_at INTEGER');
      addColumnIfMissing(db, 'chats', 'first_response_kind', 'first_response_kind TEXT');
      addColumnIfMissing(db, 'chats', 'first_human_response_at', 'first_human_response_at INTEGER');
      db.run(`
        CREATE TABLE IF NOT EXISTS conversation_lifecycle_events (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          from_status TEXT,
          to_status TEXT,
          assignee TEXT,
          actor TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_chats_conversation_status ON chats(conversation_status, COALESCE(last_timestamp, 0) DESC);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_chats_assignee ON chats(assignee);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_lifecycle_events_chat ON conversation_lifecycle_events(chat_id, created_at DESC);`);
    } },
    // #320: a database whose baseline already ran keeps its drafts table, so the claim gate column
    // has to arrive as its own step or every draft read and write fails on an upgraded install.
    { version: 5, name: 'draft_claim_gate', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'claim_gate', 'claim_gate TEXT');
    } },
    { version: 6, name: 'native_choice_receipt', up: (db) => {
      addColumnIfMissing(db, 'messages', 'native_choice_json', 'native_choice_json TEXT');
    } },
    // #321: the per-turn rule trace the dashboard renders beside each reply and draft. Drafts
    // carry their own copy; sent replies read theirs from rule_traces by inbound message id.
    { version: 7, name: 'rule_traces', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'rule_trace', 'rule_trace TEXT');
      db.run(`
        CREATE TABLE IF NOT EXISTS rule_traces (
          inbound_message_id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          trace_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_rule_traces_chat ON rule_traces(chat_id, created_at DESC);`);
    } },
    // #459: the prompt versions that produced a draft, so an approved send keeps its audit trail.
    { version: 8, name: 'draft_prompt_stamp', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'prompt_stamp', 'prompt_stamp TEXT');
    } },
    // #495: message edit/delete awareness. The live row carries the
    // corrected text (or a tombstone); every superseded text is retained
    // in message_edits for audit and as-of reconstruction, never for the
    // model. Mirrors PostgreSQL migration 009.
    { version: 9, name: 'message_edit_delete', up: (db) => {
      addColumnIfMissing(db, 'messages', 'edited_at', 'edited_at INTEGER');
      addColumnIfMissing(db, 'messages', 'edit_count', 'edit_count INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'messages', 'deleted_at', 'deleted_at INTEGER');
      db.run(`
        CREATE TABLE IF NOT EXISTS message_edits (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          previous_text TEXT NOT NULL,
          new_text TEXT,
          actor TEXT,
          edited_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_message_edits_message ON message_edits(chat_id, message_id, edited_at);`);
    } },
    // #585: chat-list discovery. name_sort is the normalized (Arabic+Latin
    // folded) name key for the name sort and its keyset cursor; search_text
    // is the normalized discovery blob (chat name, CRM contact name, phone
    // digits, JID) matched by substring. Backfilled here, maintained by
    // saveChat/saveDossier afterwards.
    { version: 10, name: 'chat_list_discovery', up: (db) => {
      addColumnIfMissing(db, 'chats', 'name_sort', "name_sort TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(db, 'chats', 'search_text', "search_text TEXT NOT NULL DEFAULT ''");
      const rows = db.query<Record<string, unknown>, []>(
        `SELECT c.id, c.name, c.phone_number, d.name AS contact_name, d.phone AS contact_phone
         FROM chats c LEFT JOIN contact_dossiers d ON d.chat_id = c.id;`,
      ).all();
      for (const row of rows) {
        const id = textColumn(row, 'id');
        const name = textColumn(row, 'name');
        db.run('UPDATE chats SET name_sort = ?, search_text = ? WHERE id = ?;', [
          chatNameSortKey(name),
          buildChatSearchText({
            id,
            name,
            contactName: optionalText(row, 'contact_name'),
            phoneNumber: optionalText(row, 'phone_number'),
            contactPhone: optionalText(row, 'contact_phone'),
          }),
          id,
        ]);
      }
      db.run(`CREATE INDEX IF NOT EXISTS idx_chats_name_sort ON chats(name_sort, id);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_chats_unread_activity ON chats(unread_count DESC, COALESCE(last_timestamp, 0) DESC, id);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_chats_group_activity ON chats(is_group, COALESCE(last_timestamp, 0) DESC, id);`);
    } },
    // #584: voice/file media metadata on message records (bytes stay out).
    // Renumbered 11 behind main's v10 chat_list_discovery (was 9 pre-rebase).
    { version: 11, name: 'message_media_metadata', up: (db) => {
      addColumnIfMissing(db, 'messages', 'media_kind', 'media_kind TEXT');
      addColumnIfMissing(db, 'messages', 'media_mimetype', 'media_mimetype TEXT');
      addColumnIfMissing(db, 'messages', 'media_file_name', 'media_file_name TEXT');
      addColumnIfMissing(db, 'messages', 'media_size_bytes', 'media_size_bytes INTEGER');
      addColumnIfMissing(db, 'messages', 'duration_seconds', 'duration_seconds REAL');
      addColumnIfMissing(db, 'messages', 'waveform_present', 'waveform_present INTEGER');
    } },
    // #297: drafts carry the intent and gate verdict that produced them, and every
    // decision's outcome lands in the append-only draft_outcomes store so the
    // autopilot gate can be calibrated from the owner's own decisions.
    // Renumbered 12 behind #584's v11 message_media_metadata at integration.
    { version: 12, name: 'draft_outcomes', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'intent', 'intent TEXT');
      addColumnIfMissing(db, 'drafts', 'gate_json', 'gate_json TEXT');
      ensureDraftOutcomesSchema(db);
    } },
    // #321: the open continuous-rule windows of a chat, so a rule matched before a restart
    // still governs the turns after it. One row per (chat, rule); a window that expires or
    // whose rule is edited away is deleted, never left to fire again.
    // Renumbered 13 behind v11 message_media_metadata and v12 draft_outcomes at integration.
    { version: 13, name: 'rule_windows', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS rule_windows (
          chat_id TEXT NOT NULL,
          rule_id TEXT NOT NULL,
          turns_remaining INTEGER NOT NULL,
          continuous_turns INTEGER NOT NULL,
          last_fired_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, rule_id)
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_rule_windows_chat ON rule_windows(chat_id);`);
    } },
    // #320: the claim-gate verdict of each turn, keyed like rule traces by the inbound
    // message, so a sent reply renders its gate evidence beside the message itself and a
    // held draft the owner later sends still shows why it held.
    // Renumbered 14 behind v11-v13 (#584, #297, #321) at integration.
    { version: 14, name: 'claim_gate_traces', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS claim_gate_traces (
          inbound_message_id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          trace_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_claim_gate_traces_chat ON claim_gate_traces(chat_id, created_at DESC);`);
    } },
    // #320 backfill: the audit ledger of historical claim-trace backfill runs (counts only).
    // Renumbered 15 at integration.
    { version: 15, name: 'claim_backfill_runs', up: (db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS claim_backfill_runs (
          id TEXT PRIMARY KEY,
          actor TEXT NOT NULL,
          dry_run INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER NOT NULL,
          batch_size INTEGER NOT NULL,
          cursor TEXT,
          next_cursor TEXT,
          done INTEGER NOT NULL,
          counts_json TEXT NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_claim_backfill_runs_started ON claim_backfill_runs(started_at DESC);`);

    } },
    // #578/#582/#579/#625/#580 renumbered 16-20 behind v11-v15 at integration.
    // #578: cross-chat message search. The FTS5 index holds Arabic-normalized
    // surface tokens plus stems (messageSearchBody), keyed by messages.rowid;
    // chat_id rides along unindexed so data-subject erasure can address rows
    // by contact. The delete trigger keeps the index in step with every
    // message deletion path (clear, delete chat, erasure, reset).
    { version: 16, name: 'message_search_index', up: (db) => {
      db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(body, chat_id UNINDEXED, tokenize='unicode61');`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_messages_time_id ON messages(timestamp DESC, id DESC);`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);
      db.run(`
        CREATE TRIGGER IF NOT EXISTS messages_search_fts_ad AFTER DELETE ON messages BEGIN
          DELETE FROM message_search_fts WHERE rowid = old.rowid;
        END;
      `);
      // Clear first so a replayed migration (schema_migrations rolled back
      // with the index table left behind) refills instead of colliding on
      // FTS rowids. db.run, not prepare: an unfinalized prepared statement
      // keeps the file locked past close() in bun:sqlite (FL-092).
      db.run('DELETE FROM message_search_fts;');
      const rows = db.query<{ rowid: number; chat_id: string; text: string; transcription: string | null }, []>(
        'SELECT rowid, chat_id, text, transcription FROM messages;',
      ).all();
      for (const row of rows) {
        db.run('INSERT INTO message_search_fts(rowid, body, chat_id) VALUES (?, ?, ?);', [
          row.rowid, messageSearchBody(row.text, row.transcription ?? undefined), row.chat_id,
        ]);
      }
    } },
    // #582: contact-centric retrieval reads messages by sender (group
    // participation, last interaction); the chat-time index cannot serve it.
    // The index itself already exists from v10 (#578 created it for search
    // sender filters); IF NOT EXISTS keeps this a no-op there.
    { version: 17, name: 'sender_index', up: (db) => {
      db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);
    } },
    // #579: durable media descriptors for lazy retrieval by message reference.
    // Bytes live in the content-hash cache beside the database, never in SQLite.
    { version: 18, name: 'media_descriptors', up: (db) => {
      createMediaDescriptorTable(db);
    } },
    // #625: dossier fact provenance. Facts/commitments gain per-record
    // source messages and a stale/retracted lifecycle so a fact extracted
    // from a message the customer later edits or deletes (#495) stops
    // asserting retracted content. `facts_json`/`commitments_json` stay
    // the active-only projection every existing reader already consumes;
    // the full records (incl. tombstones) live in the meta columns, and
    // every transition lands in dossier_fact_audit (ids/reasons only —
    // never fact text). Mirrors PostgreSQL migration 022.
    { version: 19, name: 'dossier_fact_provenance', up: (db) => {
      addColumnIfMissing(db, 'contact_dossiers', 'facts_meta_json', 'facts_meta_json TEXT');
      addColumnIfMissing(db, 'contact_dossiers', 'commitments_meta_json', 'commitments_meta_json TEXT');
      db.run(`
        CREATE TABLE IF NOT EXISTS dossier_fact_audit (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL,
          record_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          action TEXT NOT NULL,
          detail_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_dossier_fact_audit_chat ON dossier_fact_audit(chat_id, created_at);`);
    } },
    // #580: per-chat history coverage watermark + message ingest provenance.
    // Existing rows keep NULL provenance (stored before tracking) and their
    // coverage starts `unknown`: local history exists, but no sync has yet
    // proven how far back it reaches. Mirrors PostgreSQL migration 023.
    { version: 20, name: 'history_coverage', up: (db) => {
      addColumnIfMissing(db, 'messages', 'provenance', 'provenance TEXT');
      db.run(`
        CREATE TABLE IF NOT EXISTS history_coverage (
          chat_id TEXT PRIMARY KEY,
          oldest_message_id TEXT,
          oldest_message_at INTEGER,
          newest_message_at INTEGER,
          message_count INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'unknown',
          last_sync_at INTEGER,
          last_source TEXT,
          backfill_status TEXT NOT NULL DEFAULT 'idle',
          backfill_anchor_id TEXT,
          backfill_anchor_at INTEGER,
          backfill_batches INTEGER NOT NULL DEFAULT 0,
          backfill_fetched INTEGER NOT NULL DEFAULT 0,
          backfill_updated_at INTEGER,
          backfill_error TEXT
        );
      `);
      db.run(`CREATE INDEX IF NOT EXISTS idx_history_coverage_state ON history_coverage(state);`);
      db.run(`
        INSERT OR IGNORE INTO history_coverage (chat_id, oldest_message_id, oldest_message_at, newest_message_at, message_count, state)
        SELECT chat_id,
          (SELECT id FROM messages m2 WHERE m2.chat_id = m.chat_id ORDER BY timestamp ASC, id ASC LIMIT 1),
          MIN(timestamp), MAX(timestamp), COUNT(*), 'unknown'
        FROM messages m GROUP BY chat_id;
      `);
    } },
    // #497: a held poll draft keeps its poll; approval sends the poll, not its question as text.
    // Renumbered 21 behind #580's v20 history_coverage at integration (was 11).
    { version: 21, name: 'draft_poll', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'poll_json', 'poll_json TEXT');
    } },
    // #622 (renumbered 22-24 behind #497's v21 draft_poll at integration; was 12-14):
    // share drafts carry their configured source id across restarts,
    // and inbound pins/cards keep their typed payloads beside the summary.
    { version: 22, name: 'shareable_sources', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'share_selection', 'share_selection TEXT');
      addColumnIfMissing(db, 'messages', 'location_json', 'location_json TEXT');
      addColumnIfMissing(db, 'messages', 'contact_json', 'contact_json TEXT');
    } },
    // #504: live-location shares keep their sequenced session state on
    // the anchor message, beside the static pin payload.
    { version: 23, name: 'live_location', up: (db) => {
      addColumnIfMissing(db, 'messages', 'live_location_json', 'live_location_json TEXT');
    } },
    // #504 remainder: owner live-share sessions — the control state
    // (sequence discipline, send bound, expiry) behind the anchor pin.
    { version: 24, name: 'live_share_sessions', up: (db) => {
      createLiveShareSessionsTable(db);
    } },
    // A draft keeps the voice-note choice and the interactive prompt the moderator gave it, so an
    // approval after a reload sends what was drafted instead of plain text.
    { version: 25, name: 'draft_voice_interactive', up: (db) => {
      addColumnIfMissing(db, 'drafts', 'send_as_voice_note', 'send_as_voice_note INTEGER');
      addColumnIfMissing(db, 'drafts', 'interactive_json', 'interactive_json TEXT');
    } },
    // #905: operator internal notes on a conversation. Strictly internal (never in prompts or sends).
    { version: 26, name: 'conversation_notes', up: (db) => {
      createConversationNotesTable(db);
    } },
    // #899: SLA escalation ladder settings, per-chat state, and notification dedup ledger.
    // Mirrors PostgreSQL migration 044.
    { version: 27, name: 'conversation_sla', up: (db) => {
      createConversationSlaTables(db);
    } },
    // #961: group anti-forward owner-review flags (metadata only, deduped
    // per message). Mirrors PostgreSQL migration 049.
    { version: 28, name: 'group_anti_forward_flags', up: (db) => {
      createGroupAntiForwardTable(db);
    } },
    // #923: owner-authored standing agreements per contact. Mirrors PostgreSQL migration 051.
    { version: 29, name: 'contact_agreements', up: (db) => {
      createContactAgreementsTable(db);
    } },
  ]);
}

/** The schema as releases up to 1.9 created it; safe to run on any of their databases. */
function createBaselineSchema(db: Database): void {

  db.run(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone_number TEXT,
      unread_count INTEGER DEFAULT 0,
      last_message TEXT,
      last_timestamp INTEGER,
      is_group INTEGER DEFAULT 0,
      agent_mode TEXT DEFAULT 'autopilot',
      avatar_url TEXT
    );
  `);
  addColumnIfMissing(db, 'chats', 'group_policy', 'group_policy TEXT');
  db.run(`CREATE INDEX IF NOT EXISTS idx_chats_last_timestamp ON chats(last_timestamp DESC);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_chats_last_timestamp_coalesce ON chats(COALESCE(last_timestamp, 0) DESC);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      sender_name TEXT,
      text TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      is_from_me INTEGER NOT NULL,
      type TEXT DEFAULT 'text',
      reply_to_id TEXT,
      quoted_json TEXT,
      reactions_json TEXT,
      transcription TEXT,
      status TEXT DEFAULT 'sent'
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON messages(chat_id, timestamp);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_sender_time ON messages(sender, timestamp DESC, id DESC);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS contact_dossiers (
      chat_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      stage TEXT DEFAULT 'lead',
      facts_json TEXT DEFAULT '[]',
      commitments_json TEXT DEFAULT '[]',
      preferred_tone TEXT,
      notes TEXT,
      updated_at INTEGER NOT NULL
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      incoming_message_id TEXT NOT NULL,
      incoming_text TEXT NOT NULL,
      proposed_reply TEXT NOT NULL,
      reasoning TEXT NOT NULL,
      confidence REAL NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      tool_call TEXT
    );
  `);
  addColumnIfMissing(db, 'drafts', 'tool_call', 'tool_call TEXT');
  addColumnIfMissing(db, 'drafts', 'claim_gate', 'claim_gate TEXT');
  addColumnIfMissing(db, 'drafts', 'rule_trace', 'rule_trace TEXT');
  addColumnIfMissing(db, 'drafts', 'prompt_stamp', 'prompt_stamp TEXT');
  addColumnIfMissing(db, 'drafts', 'intent', 'intent TEXT');
  addColumnIfMissing(db, 'drafts', 'gate_json', 'gate_json TEXT');
  addColumnIfMissing(db, 'drafts', 'poll_json', 'poll_json TEXT');
  addColumnIfMissing(db, 'drafts', 'share_selection', 'share_selection TEXT');
  addColumnIfMissing(db, 'messages', 'location_json', 'location_json TEXT');
  addColumnIfMissing(db, 'messages', 'contact_json', 'contact_json TEXT');
  addColumnIfMissing(db, 'messages', 'live_location_json', 'live_location_json TEXT');
  createLiveShareSessionsTable(db);
  db.run(`
    CREATE TABLE IF NOT EXISTS rule_traces (
      inbound_message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      trace_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_rule_traces_chat ON rule_traces(chat_id, created_at DESC);`);
  db.run(`
    CREATE TABLE IF NOT EXISTS claim_gate_traces (
      inbound_message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      trace_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_claim_gate_traces_chat ON claim_gate_traces(chat_id, created_at DESC);`);
  db.run(`
    CREATE TABLE IF NOT EXISTS claim_backfill_runs (
      id TEXT PRIMARY KEY,
      actor TEXT NOT NULL,
      dry_run INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      batch_size INTEGER NOT NULL,
      cursor TEXT,
      next_cursor TEXT,
      done INTEGER NOT NULL,
      counts_json TEXT NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_claim_backfill_runs_started ON claim_backfill_runs(started_at DESC);`);
  db.run(`
    CREATE TABLE IF NOT EXISTS rule_windows (
      chat_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      turns_remaining INTEGER NOT NULL,
      continuous_turns INTEGER NOT NULL,
      last_fired_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, rule_id)
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_rule_windows_chat ON rule_windows(chat_id);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_drafts_pending ON drafts(status, created_at DESC);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_drafts_chat_status ON drafts(chat_id, status, created_at DESC);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS contact_memories (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      jid TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_contact_memories_jid ON contact_memories(brand_id, jid);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS learning_states (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      state_type TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_learning_states_brand ON learning_states(brand_id, state_type);`);

  db.run(`
    CREATE TABLE IF NOT EXISTS learning_reflections (
      id TEXT PRIMARY KEY,
      brand_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      trigger_reason TEXT NOT NULL,
      input_message_count INTEGER NOT NULL,
      self_corrections_count INTEGER DEFAULT 0,
      rules_added INTEGER DEFAULT 0,
      facts_added INTEGER DEFAULT 0,
      summary TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_learning_reflections_chat ON learning_reflections(chat_id, created_at);`);
}
