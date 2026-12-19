/**
 * #497: durable poll store — poll definitions, the per-poll decryption
 * secret, and one current vote per voter.
 *
 * Why durable: Baileys decrypts a vote only with the poll creation
 * message's `messageSecret`; the socket's raw-message cache is in-memory
 * and bounded, so without this store every restart (or cache eviction)
 * would silently orphan live polls. The secret never leaves this module:
 * it is not returned by any results/read surface, never logged, and never
 * placed in events or API payloads — `getPollSecret` exists solely so the
 * transport can hand it to Baileys' decryption lookup.
 *
 * Vote semantics (WhatsApp allows changing a vote): the latest vote per
 * voter wins, ordered by the vote's own sender timestamp. A vote older
 * than the stored one is stale and ignored; an empty selection retracts
 * the vote. Votes arriving after close/expiry are recorded as late and
 * never counted, so a tally can never move after its final result.
 */

import type { Database } from 'bun:sqlite';
import { runMigrations } from '../persistence/sqlite/migrations';
import { isRecord } from './sqlite-values';
import {
  POLL_DEFAULT_TTL_MS,
  type PollPayload,
  type PollResults,
  type PollState,
  type PollVoteSelection,
} from './poll-message';

export interface RegisterPollInput {
  chatId: string;
  pollMessageId: string;
  creatorJid: string;
  payload: PollPayload;
  /** 32-byte poll encryption secret; stored base64, never exposed. */
  messageSecret?: Uint8Array;
  source: 'outbound' | 'inbound';
  intentId?: string;
  createdAt: number;
}

export interface RecordVoteInput {
  chatId: string;
  pollMessageId: string;
  voterJid: string;
  voterName?: string;
  selectedIndexes: number[];
  /** The vote's sender timestamp (ms); orders change-of-vote races. */
  votedAtMs: number;
  /** Wall-clock record time; defaults to the vote timestamp. */
  nowMs?: number;
}

interface PollRow {
  poll_message_id: string;
  chat_id: string;
  creator_jid: string;
  question: string;
  options_json: string;
  selectable_count: number;
  message_secret_b64: string | null;
  state: string;
  source: string;
  intent_id: string | null;
  created_at: number;
  expires_at: number | null;
  closed_at: number | null;
  undecryptable_votes: number;
  invalid_votes: number;
}

interface VoteRow {
  voter_jid: string;
  voter_name: string | null;
  selected_json: string;
  voted_at_ms: number;
}

const parseOptions = (json: string): string[] => {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
};

const parseIndexes = (json: string): number[] => {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value)
    ? value.filter((entry): entry is number => typeof entry === 'number' && Number.isSafeInteger(entry))
    : [];
};

const sameIndexes = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);
const decodePollRow = (value: unknown): PollRow | undefined => {
  if (!isRecord(value)) return undefined;
  const {
    poll_message_id, chat_id, creator_jid, question, options_json, selectable_count,
    message_secret_b64, state, source, intent_id, created_at, expires_at, closed_at,
    undecryptable_votes, invalid_votes
  } = value;
  if (
    typeof poll_message_id !== 'string' || typeof chat_id !== 'string' || typeof creator_jid !== 'string' ||
    typeof question !== 'string' || typeof options_json !== 'string' || typeof selectable_count !== 'number' ||
    typeof state !== 'string' || typeof source !== 'string' || typeof created_at !== 'number'
  ) return undefined;
  return {
    poll_message_id, chat_id, creator_jid, question, options_json, selectable_count,
    message_secret_b64: typeof message_secret_b64 === 'string' ? message_secret_b64 : null,
    state, source,
    intent_id: typeof intent_id === 'string' ? intent_id : null,
    created_at,
    expires_at: typeof expires_at === 'number' ? expires_at : null,
    closed_at: typeof closed_at === 'number' ? closed_at : null,
    undecryptable_votes: typeof undecryptable_votes === 'number' ? undecryptable_votes : 0,
    invalid_votes: typeof invalid_votes === 'number' ? invalid_votes : 0
  };
};

const decodeVoteRow = (value: unknown): VoteRow | undefined => {
  if (!isRecord(value)) return undefined;
  const { voter_jid, voter_name, selected_json, voted_at_ms } = value;
  if (typeof voter_jid !== 'string' || typeof selected_json !== 'string' || typeof voted_at_ms !== 'number') return undefined;
  return { voter_jid, voter_name: typeof voter_name === 'string' ? voter_name : null, selected_json, voted_at_ms };
};

const decodePollRows = (values: unknown[]): PollRow[] => values.flatMap((value) => {
  const row = decodePollRow(value);
  return row ? [row] : [];
});


export class PollStore {
  constructor(private readonly db: Database) {
    runMigrations(db, 'memory.polls', [
      {
        version: 1,
        name: 'polls_baseline',
        up: (migrationDb) => {
          migrationDb.run(`
            CREATE TABLE IF NOT EXISTS polls (
              poll_message_id TEXT PRIMARY KEY,
              chat_id TEXT NOT NULL,
              creator_jid TEXT NOT NULL,
              question TEXT NOT NULL,
              options_json TEXT NOT NULL,
              selectable_count INTEGER NOT NULL,
              message_secret_b64 TEXT,
              state TEXT NOT NULL DEFAULT 'open',
              source TEXT NOT NULL,
              intent_id TEXT,
              created_at INTEGER NOT NULL,
              expires_at INTEGER,
              closed_at INTEGER,
              undecryptable_votes INTEGER NOT NULL DEFAULT 0,
              invalid_votes INTEGER NOT NULL DEFAULT 0
            )
          `);
          migrationDb.run('CREATE INDEX IF NOT EXISTS idx_polls_chat ON polls(chat_id, created_at DESC)');
          migrationDb.run('CREATE INDEX IF NOT EXISTS idx_polls_expiry ON polls(state, expires_at)');
          migrationDb.run(`
            CREATE TABLE IF NOT EXISTS poll_votes (
              poll_message_id TEXT NOT NULL REFERENCES polls(poll_message_id),
              chat_id TEXT NOT NULL,
              voter_jid TEXT NOT NULL,
              voter_name TEXT,
              selected_json TEXT NOT NULL,
              voted_at_ms INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (poll_message_id, voter_jid)
            )
          `);
          migrationDb.run('CREATE INDEX IF NOT EXISTS idx_poll_votes_chat ON poll_votes(chat_id, poll_message_id)');
        },
      },
    ]);
  }

  private atomic<T>(work: () => T): T {
    let result: { value: T } | undefined;
    this.db.transaction(() => { result = { value: work() }; }).immediate();
    if (!result) throw new Error('SQLite transaction callback did not run');
    return result.value;
  }

  private pollRow(chatId: string, pollMessageId: string): PollRow | undefined {
    const row = this.db.prepare('SELECT * FROM polls WHERE poll_message_id = ? AND chat_id = ? LIMIT 1')
      .get(pollMessageId, chatId);
    return decodePollRow(row);
  }

  private pollRowById(pollMessageId: string): PollRow | undefined {
    const row = this.db.prepare('SELECT * FROM polls WHERE poll_message_id = ? LIMIT 1').get(pollMessageId);
    return decodePollRow(row);
  }

  private votesFor(pollMessageId: string): VoteRow[] {
    const rows: unknown[] = this.db.prepare(
      'SELECT voter_jid, voter_name, selected_json, voted_at_ms FROM poll_votes WHERE poll_message_id = ? ORDER BY voted_at_ms ASC, voter_jid ASC',
    ).all(pollMessageId);
    return rows.flatMap((row) => {
      const decoded = decodeVoteRow(row);
      return decoded ? [decoded] : [];
    });
  }

  private resultsFrom(row: PollRow): PollResults {
    const options = parseOptions(row.options_json);
    const votes = this.votesFor(row.poll_message_id);
    const tallies = options.map((name, index) => ({ index, name, votes: 0, voters: [] as string[] }));
    for (const vote of votes) {
      for (const index of parseIndexes(vote.selected_json)) {
        const tally = tallies[index];
        if (tally) {
          tally.votes += 1;
          tally.voters.push(vote.voter_jid);
        }
      }
    }
    const state: PollState = row.state === 'closed' ? 'closed' : row.state === 'expired' ? 'expired' : 'open';
    return {
      pollMessageId: row.poll_message_id,
      chatId: row.chat_id,
      question: row.question,
      options: tallies,
      selectableCount: row.selectable_count,
      state,
      totalVoters: votes.length,
      createdAt: row.created_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}),
      undecryptableVotes: row.undecryptable_votes,
      invalidVotes: row.invalid_votes,
    };
  }

  /**
   * Registers a poll once. Re-registration (socket echo of our own send,
   * history replay) keeps the first definition and only fills a missing
   * secret/intent link, so tallies and lifecycle never reset.
   */
  registerPoll(input: RegisterPollInput): PollResults {
    return this.atomic(() => {
      const existing = this.pollRowById(input.pollMessageId);
      const expiresAt = input.createdAt + (input.payload.durationMs ?? POLL_DEFAULT_TTL_MS);
      if (!existing) {
        this.db.prepare(`
          INSERT INTO polls (
            poll_message_id, chat_id, creator_jid, question, options_json, selectable_count,
            message_secret_b64, state, source, intent_id, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
        `).run(
          input.pollMessageId, input.chatId, input.creatorJid, input.payload.question,
          JSON.stringify(input.payload.options), input.payload.selectableCount,
          input.messageSecret ? Buffer.from(input.messageSecret).toString('base64') : null,
          input.source, input.intentId ?? null, input.createdAt, expiresAt,
        );
      } else {
        if (existing.message_secret_b64 === null && input.messageSecret) {
          this.db.prepare('UPDATE polls SET message_secret_b64 = ? WHERE poll_message_id = ?')
            .run(Buffer.from(input.messageSecret).toString('base64'), input.pollMessageId);
        }
        if (existing.intent_id === null && input.intentId) {
          this.db.prepare('UPDATE polls SET intent_id = ? WHERE poll_message_id = ?')
            .run(input.intentId, input.pollMessageId);
        }
      }
      const row = this.pollRowById(input.pollMessageId);
      if (!row) throw new Error('Poll registration did not persist');
      return this.resultsFrom(row);
    });
  }

  getResults(chatId: string, pollMessageId: string): PollResults | undefined {
    const row = this.pollRow(chatId, pollMessageId);
    return row ? this.resultsFrom(row) : undefined;
  }

  listPolls(chatId: string, limit = 20): PollResults[] {
    const rows: unknown[] = this.db.prepare(
      'SELECT * FROM polls WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?',
    ).all(chatId, Math.max(1, Math.min(limit, 100)));
    return decodePollRows(rows).map((row) => this.resultsFrom(row));
  }

  /** Internal decryption seam for the transport; never expose beyond it. */
  getPollSecret(chatId: string, pollMessageId: string): Buffer | null {
    const row = this.pollRow(chatId, pollMessageId) ?? this.pollRowById(pollMessageId);
    if (!row?.message_secret_b64) return null;
    const secret = Buffer.from(row.message_secret_b64, 'base64');
    return secret.length === 32 ? secret : null;
  }

  /** Creator + secret for the transport's own decryption fallback. */
  getPollDecryptionContext(chatId: string, pollMessageId: string): { creatorJid: string; secret: Buffer; options: string[]; selectableCount: number } | null {
    const row = this.pollRow(chatId, pollMessageId) ?? this.pollRowById(pollMessageId);
    if (!row?.message_secret_b64) return null;
    const secret = Buffer.from(row.message_secret_b64, 'base64');
    if (secret.length !== 32) return null;
    return {
      creatorJid: row.creator_jid,
      secret,
      options: parseOptions(row.options_json),
      selectableCount: row.selectable_count,
    };
  }

  noteUndecryptable(chatId: string, pollMessageId: string): void {
    this.db.prepare('UPDATE polls SET undecryptable_votes = undecryptable_votes + 1 WHERE poll_message_id = ? AND chat_id = ?')
      .run(pollMessageId, chatId);
  }

  noteInvalid(chatId: string, pollMessageId: string): void {
    this.db.prepare('UPDATE polls SET invalid_votes = invalid_votes + 1 WHERE poll_message_id = ? AND chat_id = ?')
      .run(pollMessageId, chatId);
  }

  /**
   * Applies one decrypted vote. Returns the deterministic selection every
   * downstream surface (events, automations, UI) reads, so all of them
   * agree on whether this vote changed anything.
   */
  recordVote(input: RecordVoteInput): PollVoteSelection {
    return this.atomic(() => {
      const row = this.pollRow(input.chatId, input.pollMessageId);
      const base = {
        pollMessageId: input.pollMessageId,
        voterJid: input.voterJid,
        votedAtMs: input.votedAtMs,
      };
      if (!row) {
        return { ...base, status: 'unknown_poll', selectedIndexes: [], selectedOptions: [], previousIndexes: [], changed: false, totalVoters: 0, tallies: [], crossedThresholds: [] };
      }
      const options = parseOptions(row.options_json);
      const before = this.resultsFrom(row);
      const beforeTallies = before.options.map((option) => option.votes);
      const finish = (status: PollVoteSelection['status'], previousIndexes: number[], changed: boolean, appliedIndexes: number[] = []): PollVoteSelection => {
        const after = this.resultsFrom(this.pollRowById(input.pollMessageId) ?? row);
        const crossedThresholds = after.options
          .filter((option) => (beforeTallies[option.index] ?? 0) < option.votes)
          .map((option) => ({ optionIndex: option.index, votes: option.votes }));
        const effectiveIndexes = status === 'applied' ? appliedIndexes : previousIndexes;
        return {
          ...base,
          status,
          selectedIndexes: effectiveIndexes,
          selectedOptions: effectiveIndexes
            .map((index) => options[index] ?? '')
            .filter((name) => name.length > 0),
          previousIndexes,
          changed,
          totalVoters: after.totalVoters,
          tallies: after.options.map((option) => ({ index: option.index, votes: option.votes })),
          crossedThresholds: changed ? crossedThresholds : [],
        };
      };

      // Expiry is evaluated against the vote's own timestamp: a vote cast
      // before the deadline but delivered after it still counts, and one
      // cast after it never does — arrival order cannot move the result.
      if (row.state === 'open' && row.expires_at !== null && input.votedAtMs >= row.expires_at) {
        this.db.prepare("UPDATE polls SET state = 'expired', closed_at = ? WHERE poll_message_id = ?")
          .run(row.expires_at, input.pollMessageId);
        return finish('expired', [], false);
      }
      if (row.state === 'closed') return finish('closed', [], false);
      if (row.state === 'expired') return finish('expired', [], false);

      const validIndexes = [...new Set(input.selectedIndexes)].toSorted((a, b) => a - b);
      if (validIndexes.some((index) => index < 0 || index >= options.length) || validIndexes.length > row.selectable_count) {
        this.db.prepare('UPDATE polls SET invalid_votes = invalid_votes + 1 WHERE poll_message_id = ?')
          .run(input.pollMessageId);
        return finish('invalid', [], false);
      }

      const existing = decodeVoteRow(this.db.prepare(
        'SELECT voter_jid, voter_name, selected_json, voted_at_ms FROM poll_votes WHERE poll_message_id = ? AND voter_jid = ? LIMIT 1',
      ).get(input.pollMessageId, input.voterJid));
      const previousIndexes = existing ? parseIndexes(existing.selected_json) : [];
      if (existing && input.votedAtMs < existing.voted_at_ms) {
        return finish('stale', previousIndexes, false);
      }
      if (existing && sameIndexes(previousIndexes, validIndexes)) {
        return finish('unchanged', previousIndexes, false);
      }

      if (validIndexes.length === 0) {
        // Retracted vote: the voter's selections leave the tally entirely.
        this.db.prepare('DELETE FROM poll_votes WHERE poll_message_id = ? AND voter_jid = ?')
          .run(input.pollMessageId, input.voterJid);
      } else {
        this.db.prepare(`
          INSERT INTO poll_votes (poll_message_id, chat_id, voter_jid, voter_name, selected_json, voted_at_ms, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(poll_message_id, voter_jid) DO UPDATE SET
            voter_name = excluded.voter_name,
            selected_json = excluded.selected_json,
            voted_at_ms = excluded.voted_at_ms,
            updated_at = excluded.updated_at
        `).run(
          input.pollMessageId, input.chatId, input.voterJid, input.voterName ?? null,
          JSON.stringify(validIndexes), input.votedAtMs, input.nowMs ?? input.votedAtMs,
        );
      }
      return finish('applied', previousIndexes, true, validIndexes);
    });
  }

  /** Closes a poll (owner action or expiry). Returns final results once; later closes are no-ops. */
  closePoll(chatId: string, pollMessageId: string, nowMs: number, reason: 'owner' | 'expired'): PollResults | undefined {
    return this.atomic(() => {
      const row = this.pollRow(chatId, pollMessageId);
      if (!row || row.state !== 'open') return undefined;
      const closedAt = reason === 'expired' && row.expires_at !== null ? row.expires_at : nowMs;
      this.db.prepare('UPDATE polls SET state = ?, closed_at = ? WHERE poll_message_id = ?')
        .run(reason === 'expired' ? 'expired' : 'closed', closedAt, pollMessageId);
      const updated = this.pollRowById(pollMessageId);
      return updated ? this.resultsFrom(updated) : undefined;
    });
  }

  /** Expires every open poll past its deadline; returns the newly expired results. */
  expireDue(nowMs: number): PollResults[] {
    return this.atomic(() => {
      const rows = decodePollRows(this.db.prepare(
        "SELECT * FROM polls WHERE state = 'open' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT 100",
      ).all(nowMs));
      const expired: PollResults[] = [];
      for (const row of rows) {
        this.db.prepare("UPDATE polls SET state = 'expired', closed_at = ? WHERE poll_message_id = ? AND state = 'open'")
          .run(row.expires_at, row.poll_message_id);
        const updated = this.pollRowById(row.poll_message_id);
        if (updated) expired.push(this.resultsFrom(updated));
      }
      return expired;
    });
  }
}
