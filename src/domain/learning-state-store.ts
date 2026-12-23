/**
 * Learning workbook and notebook state and the reflection run log. Moved out of db.ts (#270) with
 * no behavior change; SqliteStore keeps these methods as delegates. The tables are still created
 * by db.ts.
 */
import type { Database } from 'bun:sqlite';
import { decodeReflection, numberColumn, optionalNumber, sqliteRow, textColumn } from './db-decoders';

export class LearningStateStore {
  constructor(private readonly db: Database) {}

  saveLearningState(brandId: string, stateType: 'workbook' | 'notebook', content: string): void {
    const id = `${brandId}:${stateType}`;
    const now = Date.now();
    const existing = this.db.query('SELECT version FROM learning_states WHERE id = ? LIMIT 1').get(id);
    const version = existing === null ? 1 : (optionalNumber(sqliteRow(existing), 'version') ?? 0) + 1;

    this.db.prepare(`
      INSERT INTO learning_states (id, brand_id, state_type, content, version, updated_at)
      VALUES ($id, $brand_id, $state_type, $content, $version, $updated_at)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        version = excluded.version,
        updated_at = excluded.updated_at;
    `).run({
      $id: id,
      $brand_id: brandId,
      $state_type: stateType,
      $content: content,
      $version: version,
      $updated_at: now
    });
  }

  getLearningState(brandId: string, stateType: 'workbook' | 'notebook'): { content: string; version: number; updatedAt: number } | undefined {
    const id = `${brandId}:${stateType}`;
    const result = this.db.query('SELECT content, version, updated_at FROM learning_states WHERE id = ? LIMIT 1').get(id);
    if (result === null) return undefined;
    const row = sqliteRow(result);
    return {
      content: textColumn(row, 'content'),
      version: optionalNumber(row, 'version') ?? 1,
      updatedAt: numberColumn(row, 'updated_at')
    };
  }

  saveReflectionRun(record: {
    id?: string;
    brandId?: string;
    chatId: string;
    triggerReason: string;
    inputMessageCount: number;
    selfCorrectionsCount?: number;
    rulesAdded?: number;
    factsAdded?: number;
    summary?: string;
  }): void {
    const id = record.id || `refl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    this.db.prepare(`
      INSERT INTO learning_reflections (
        id, brand_id, chat_id, trigger_reason, input_message_count,
        self_corrections_count, rules_added, facts_added, summary, created_at
      ) VALUES (
        $id, $brand_id, $chat_id, $trigger_reason, $input_message_count,
        $self_corrections_count, $rules_added, $facts_added, $summary, $created_at
      )
    `).run({
      $id: id,
      $brand_id: record.brandId || 'default',
      $chat_id: record.chatId,
      $trigger_reason: record.triggerReason,
      $input_message_count: record.inputMessageCount,
      $self_corrections_count: record.selfCorrectionsCount || 0,
      $rules_added: record.rulesAdded || 0,
      $facts_added: record.factsAdded || 0,
      $summary: record.summary || null,
      $created_at: Date.now()
    });
  }

  getReflectionRuns(chatId?: string, limit = 20): Array<{
    id: string;
    brand_id: string;
    chat_id: string;
    trigger_reason: string;
    input_message_count: number;
    self_corrections_count: number;
    rules_added: number;
    facts_added: number;
    summary: string | null;
    created_at: number;
  }> {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit || 20)));
    const rows = chatId
      ? this.db.query('SELECT * FROM learning_reflections WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?;').all(chatId, boundedLimit)
      : this.db.query('SELECT * FROM learning_reflections ORDER BY created_at DESC LIMIT ?;').all(boundedLimit);
    return rows.map(decodeReflection);
  }
}
