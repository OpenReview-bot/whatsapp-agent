import type { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { openDatabase } from '../persistence/sqlite/datastore';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { validateTimeRule, type TimeRule, type TimeRuleAction } from './time-rules';

/**
 * #926: time rules and their execution ledger, beside the proactive store under their own migration
 * stream. A run is written under its firing key before any action happens, so a key fires once even
 * across restarts and two sweeps. Runs name the contact by chat id and go with the contact on erasure.
 */
export const MAX_TIME_RULES = 50;

export type TimeRuleOutcome = 'done' | 'partial' | 'failed';

export interface TimeRuleRun {
  readonly key: string;
  readonly ruleId: string;
  readonly chatId: string;
  readonly firedAt: number;
  readonly actions: readonly TimeRuleAction[];
  readonly outcome?: TimeRuleOutcome;
  /** Action types that failed, never their values. */
  readonly failedActions?: readonly string[];
}

type RuleRow = { id: string; brand_id: string; name: string; enabled: number; rule_json: string };
type RunRow = { key: string; rule_id: string; chat_id: string; fired_at: number; actions_json: string; outcome: string | null; failed_json: string | null };

function storedRule(row: RuleRow): TimeRule {
  const check = validateTimeRule({ ...JSON.parse(row.rule_json), name: row.name, enabled: row.enabled === 1 }, row.id);
  if (!check.ok) throw new Error(`Stored time rule ${row.id} is invalid: ${check.error}`);
  return check.rule;
}

function stringList(json: string | null): string[] {
  if (json === null) return [];
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function storedActions(json: string): TimeRuleAction[] {
  const check = validateTimeRule({ name: 'run', condition: { type: 'no_purchase', days: 1 }, actions: JSON.parse(json) }, 'run');
  return check.ok ? [...check.rule.actions] : [];
}

const isOutcome = (value: string | null): value is TimeRuleOutcome => value === 'done' || value === 'partial' || value === 'failed';

const mapRun = (row: RunRow): TimeRuleRun => {
  const failed = stringList(row.failed_json);
  return {
    key: row.key, ruleId: row.rule_id, chatId: row.chat_id, firedAt: row.fired_at, actions: storedActions(row.actions_json),
    ...(isOutcome(row.outcome) ? { outcome: row.outcome } : {}),
    ...(failed.length ? { failedActions: failed } : {}),
  };
};

export class TimeRulesStore {
  private readonly db: Database;

  constructor({ dbPath }: { dbPath: string }) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'crm.time_rules', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS crm_time_rules (
        id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
        rule_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
      db.run(`CREATE TABLE IF NOT EXISTS crm_time_rule_runs (
        key TEXT PRIMARY KEY, brand_id TEXT NOT NULL, rule_id TEXT NOT NULL, chat_id TEXT NOT NULL, fired_at INTEGER NOT NULL,
        actions_json TEXT NOT NULL, outcome TEXT, failed_json TEXT)`);
      db.run('CREATE INDEX IF NOT EXISTS idx_time_rule_runs_chat ON crm_time_rule_runs(brand_id, chat_id, fired_at DESC)');
    } }]);
  }

  /** Saves a rule as the owner wrote it, checked again here; a new rule is off unless the owner turned it on. */
  save(brandId: string, rule: TimeRule, now = Date.now()): TimeRule {
    const check = validateTimeRule(rule, rule.id);
    if (!check.ok) throw new Error(check.error);
    return sqliteTransaction(this.db, 'immediate', () => {
      const exists = this.db.query('SELECT 1 FROM crm_time_rules WHERE brand_id=? AND id=?').get(brandId, rule.id) !== null;
      const count = this.db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM crm_time_rules WHERE brand_id=?').get(brandId)?.n ?? 0;
      if (!exists && count >= MAX_TIME_RULES) throw new Error(`a brand can have at most ${MAX_TIME_RULES} time rules`);
      const body = JSON.stringify({ condition: check.rule.condition, actions: check.rule.actions });
      this.db.query(`INSERT INTO crm_time_rules (id, brand_id, name, enabled, rule_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, rule_json=excluded.rule_json, updated_at=excluded.updated_at
        WHERE crm_time_rules.brand_id=excluded.brand_id`).run(rule.id, brandId, check.rule.name, check.rule.enabled ? 1 : 0, body, now, now);
      return check.rule;
    });
  }

  list(brandId: string, options: { enabledOnly?: boolean } = {}): TimeRule[] {
    const where = options.enabledOnly ? ' AND enabled=1' : '';
    return this.db.query<RuleRow, [string]>(`SELECT * FROM crm_time_rules WHERE brand_id=?${where} ORDER BY created_at ASC, id ASC`).all(brandId).map(storedRule);
  }

  remove(brandId: string, id: string): boolean {
    return this.db.query('DELETE FROM crm_time_rules WHERE brand_id=? AND id=?').run(brandId, id).changes === 1;
  }

  /**
   * Claims a firing key before any action runs. False means the key already fired, so the caller
   * does nothing; the claim is the once-only guarantee.
   */
  claimRun(brandId: string, run: { key: string; ruleId: string; chatId: string; actions: readonly TimeRuleAction[] }, now = Date.now()): boolean {
    return this.db.query(`INSERT OR IGNORE INTO crm_time_rule_runs (key, brand_id, rule_id, chat_id, fired_at, actions_json)
      VALUES (?, ?, ?, ?, ?, ?)`).run(run.key, brandId, run.ruleId, run.chatId, now, JSON.stringify(run.actions)).changes === 1;
  }

  /** Records how a claimed run ended; failed actions are named by type only. */
  finishRun(key: string, outcome: TimeRuleOutcome, failedActions: readonly string[] = []): void {
    this.db.query('UPDATE crm_time_rule_runs SET outcome=?, failed_json=? WHERE key=?')
      .run(outcome, failedActions.length ? JSON.stringify(failedActions) : null, key);
  }

  runsForChat(brandId: string, chatId: string, limit = 50): TimeRuleRun[] {
    return this.db.query<RunRow, [string, string, number]>('SELECT * FROM crm_time_rule_runs WHERE brand_id=? AND chat_id=? ORDER BY fired_at DESC LIMIT ?')
      .all(brandId, chatId, Math.min(Math.max(1, limit), 200)).map(mapRun);
  }

  close(): void {
    this.db.close();
  }
}
