import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore, decodeRuleTrace } from '../src/domain/db';
import { readSchemaVersions } from '../src/persistence/sqlite/migrations';

// #321: continuous-rule windows persist per chat, replace atomically, and arrive as their own
// schema version so an upgraded install gains the table without losing its traces.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempStore(): { store: SqliteStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rule-windows-'));
  dirs.push(dir);
  const path = join(dir, 'store.sqlite');
  return { store: new SqliteStore({ dbPath: path }), path };
}

describe('rule windows store (#321)', () => {
  it('round-trips windows per chat and replaces the set atomically', () => {
    const { store } = tempStore();
    store.saveRuleWindows('chat-a', [{ ruleId: 'wb-1', turnsRemaining: 2, continuousTurns: 3 }], 1000);
    store.saveRuleWindows('chat-b', [{ ruleId: 'wb-2', turnsRemaining: 1, continuousTurns: 4 }], 1000);
    expect(store.getRuleWindows('chat-a').get('wb-1')).toEqual({ turnsRemaining: 2, continuousTurns: 3, lastFiredAt: 1000 });
    expect(store.getRuleWindows('chat-b').size).toBe(1);

    // The next turn resolved to no windows: the row is gone, not left to fire again.
    store.saveRuleWindows('chat-a', [], 2000);
    expect(store.getRuleWindows('chat-a').size).toBe(0);
    expect(store.getRuleWindows('chat-b').size).toBe(1);
    store.close();
  });

  it('drops malformed window rows on read and on write', () => {
    const { store, path } = tempStore();
    store.saveRuleWindows('chat-a', [
      { ruleId: 'wb-1', turnsRemaining: 0, continuousTurns: 3 },
      { ruleId: 'wb-2', turnsRemaining: 2, continuousTurns: 1 },
      { ruleId: 'wb-3', turnsRemaining: 2, continuousTurns: 3 }
    ], 1000);
    expect([...store.getRuleWindows('chat-a').keys()]).toEqual(['wb-3']);
    store.close();

    const db = new Database(path);
    db.run("INSERT INTO rule_windows (chat_id, rule_id, turns_remaining, continuous_turns, last_fired_at, updated_at) VALUES ('chat-a', 'wb-9', -1, 3, 0, 0)");
    db.close();
    const reopened = new SqliteStore({ dbPath: path });
    expect(reopened.getRuleWindows('chat-a').has('wb-9')).toBe(false);
    reopened.close();
  });

  it('records the current schema version (15) for memory.core', () => {
    const { store, path } = tempStore();
    store.close();
    const db = new Database(path, { readonly: true });
    try {
      expect(readSchemaVersions(db)).toContainEqual({ store: 'memory.core', version: 20 });
    } finally {
      db.close();
    }
  });

  it('decodes a stored trace that carries continuity fields', () => {
    const trace = decodeRuleTrace({
      rulesConsidered: ['wb-1'],
      rulesInjected: ['wb-1'],
      matches: [{
        ruleId: 'wb-1', via: 'continuous', action: 'نص', carried: true, turnsRemaining: 2, continuousTurns: 3
      }],
      misses: [{ ruleId: 'wb-2', reason: 'cap_overflow', detail: 'keyword' }],
      continuousWindows: [{ ruleId: 'wb-1', turnsRemaining: 1, continuousTurns: 3 }]
    });
    expect(trace?.matches[0]).toMatchObject({ via: 'continuous', carried: true, turnsRemaining: 2 });
    expect(trace?.misses[0]?.reason).toBe('cap_overflow');
    expect(trace?.continuousWindows).toEqual([{ ruleId: 'wb-1', turnsRemaining: 1, continuousTurns: 3 }]);
  });
});
