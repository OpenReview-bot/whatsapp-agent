/**
 * Continuous-rule windows (#321): per chat, the rules that keep applying to follow-up turns and how
 * many turns each has left. Moved out of db.ts (#270) with no behavior change; SqliteStore keeps
 * these methods as delegates. The table is still created by db.ts.
 */
import type { Database } from 'bun:sqlite';
import { sqliteRow, textColumn } from './db-decoders';

export class RuleWindowStore {
  constructor(private readonly db: Database) {}

  /** This chat's open continuous-rule windows, keyed by rule id. */
  getRuleWindows(chatId: string): Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }> {
    const rows = this.db.query('SELECT rule_id, turns_remaining, continuous_turns, last_fired_at FROM rule_windows WHERE chat_id = ?;')
      .all(chatId);
    const windows = new Map<string, { turnsRemaining: number; continuousTurns: number; lastFiredAt: number }>();
    for (const row of rows) {
      const record = sqliteRow(row);
      const turnsRemaining = record.turns_remaining;
      const continuousTurns = record.continuous_turns;
      if (typeof turnsRemaining !== 'number' || !Number.isInteger(turnsRemaining) || turnsRemaining <= 0) continue;
      if (typeof continuousTurns !== 'number' || !Number.isInteger(continuousTurns) || continuousTurns <= 1) continue;
      windows.set(textColumn(record, 'rule_id'), {
        turnsRemaining,
        continuousTurns,
        lastFiredAt: typeof record.last_fired_at === 'number' ? record.last_fired_at : 0
      });
    }
    return windows;
  }

  /**
   * Replaces a chat's windows with the set the last turn resolved to, in one transaction: a
   * window that expired or whose rule was edited away is deleted, never left behind. Bounded
   * per chat; a chat cannot accumulate windows past the rule cap by much, and the bound keeps a
   * corrupt write from growing the table without limit.
   */
  saveRuleWindows(
    chatId: string,
    windows: ReadonlyArray<{ ruleId: string; turnsRemaining: number; continuousTurns: number }>,
    now: number
  ) {
    const bounded = windows
      .filter((window) => Number.isInteger(window.turnsRemaining) && window.turnsRemaining > 0
        && Number.isInteger(window.continuousTurns) && window.continuousTurns > 1)
      .slice(0, 64);
    const write = this.db.transaction(() => {
      this.db.prepare('DELETE FROM rule_windows WHERE chat_id = $chat_id;').run({ $chat_id: chatId });
      for (const window of bounded) {
        this.db.prepare(`
          INSERT INTO rule_windows (chat_id, rule_id, turns_remaining, continuous_turns, last_fired_at, updated_at)
          VALUES ($chat_id, $rule_id, $turns_remaining, $continuous_turns, $last_fired_at, $updated_at);
        `).run({
          $chat_id: chatId,
          $rule_id: window.ruleId,
          $turns_remaining: window.turnsRemaining,
          $continuous_turns: window.continuousTurns,
          $last_fired_at: now,
          $updated_at: now
        });
      }
    });
    write();
  }
}
