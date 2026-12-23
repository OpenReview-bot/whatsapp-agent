import type { Database } from 'bun:sqlite';
import type {
  BroadcastAudienceFilter,
  BroadcastHistoryEntry,
  EligibleContact,
} from './broadcast-types';
import {
  isStringArray,
  readSqliteRow,
  readSqliteText,
} from './sqlite-values';
import { canonicalizeParticipantJid } from '../crm/phone';
import {
  readAudienceRow,
  resolveBroadcastName,
} from './broadcast-records';

/**
 * #270: the audience query behind BroadcastStore.findEligibleAudience, split out of
 * broadcast-store.ts. The store passes its database, brand and conversation-context reader.
 */
export function findEligibleBroadcastAudience(
  db: Database,
  brandId: string,
  getConversationContext: (chatId: string) => BroadcastHistoryEntry[],
  filter: BroadcastAudienceFilter = {},
  now = Date.now(),
): EligibleContact[] {
  const minMessages = Math.max(1, filter.minMessages ?? 1);
  const limit = Math.min(Math.max(1, Math.trunc(filter.limit ?? (filter.chatIds ? 500 : 100))), 500);

  if (filter.chatIds?.length === 0) return [];
  const selected = filter.chatIds?.length ? JSON.stringify(filter.chatIds.map((id) => canonicalizeParticipantJid(id))) : null;
  const stages = filter.stages?.length ? JSON.stringify(filter.stages.map((s) => s.toLowerCase())) : null;
  const queryTerms = filter.query?.trim()
    ? filter.query.toLowerCase().split(/\s+/).filter((t) => t.length >= 2)
    : [];

  // Every predicate SQLite can evaluate runs BEFORE any LIMIT. Only the
  // context-dependent text match (memories, facts, history, inferred name)
  // runs in JavaScript, over stable keyset batches ordered by recency, so
  // eligible contacts beyond the newest 500 are still found. The result cap,
  // opt-out exclusion and previous-inbound requirement are unchanged.
  const conditions: string[] = [
    'c.is_group = 0',
    "c.id NOT LIKE '%@g.us' AND c.id NOT LIKE '%@broadcast'",
    // WhatsApp's own service account (welcome/security notices) is never a campaign recipient.
    "c.id NOT IN ('0@s.whatsapp.net', '0@c.us')",
    'EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0)',
    '(SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) >= ?',
    'o.chat_id IS NULL',
  ];
  const params: (number | string)[] = [minMessages];
  if (selected) {
    conditions.push('c.id IN (SELECT value FROM json_each(?))');
    params.push(selected);
  }
  if (stages) {
    conditions.push("COALESCE(LOWER(d.stage), 'lead') IN (SELECT value FROM json_each(?))");
    params.push(stages);
  }
  if (filter.chatMode) {
    conditions.push('c.agent_mode = ?');
    params.push(filter.chatMode);
  }
  if (filter.skipActiveHours !== undefined) {
    conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) <= ?');
    params.push(now - filter.skipActiveHours * 3600000);
  }
  if (filter.activeWithinDays !== undefined) {
    conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) >= ?');
    params.push(now - filter.activeWithinDays * 86_400_000);
  }
  if (filter.inactiveAtLeastDays !== undefined) {
    conditions.push('(SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) <= ?');
    params.push(now - filter.inactiveAtLeastDays * 86_400_000);
  }

  const batchSize = 500;
  const results: EligibleContact[] = [];
  let afterTs: number | null = null;
  let afterId = '';

  while (results.length < limit) {
    const keyset = afterTs !== null
      ? ' AND (COALESCE(c.last_timestamp, 0) < ? OR (COALESCE(c.last_timestamp, 0) = ? AND c.id < ?))'
      : '';
    const batchParams = afterTs !== null ? [...params, afterTs, afterTs, afterId] : params;
    // Without a text query the SQL predicates are complete, so a single
    // right-sized batch suffices; a text query scans batch by batch until
    // the cap is reached or candidates are exhausted.
    const batchLimit = queryTerms.length > 0 ? batchSize : Math.min(batchSize, limit - results.length);
    const rows = db.query<unknown, (number | string)[]>(`
      SELECT
        c.id AS chat_id,
        c.name AS name,
        c.phone_number AS phone_number,
        c.last_timestamp AS last_timestamp,
        c.agent_mode AS agent_mode,
        COALESCE(d.stage, 'lead') AS stage,
        COALESCE(d.facts_json, '[]') AS facts_json,
        d.preferred_tone AS preferred_tone,
        d.notes AS notes,
        (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS msg_count,
        (SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id) AS max_msg_ts,
        (SELECT MAX(m.timestamp) FROM messages m WHERE m.chat_id = c.id AND m.is_from_me = 0) AS last_inbound_ts
      FROM chats c
      LEFT JOIN contact_dossiers d ON d.chat_id = c.id
      LEFT JOIN broadcast_opt_outs o ON o.chat_id = c.id
      WHERE ${conditions.join(' AND ')}${keyset}
      ORDER BY COALESCE(c.last_timestamp, 0) DESC, c.id DESC
      LIMIT ?
    `).all(...batchParams, batchLimit);
    if (rows.length === 0) break;

    for (const value of rows) {
      const row = readAudienceRow(value);
      afterTs = row.last_timestamp ?? 0;
      afterId = row.chat_id;
      if (row.msg_count < minMessages || row.last_inbound_ts === null) continue;

      let facts: string[] = [];
      try {
        const parsedFacts: unknown = JSON.parse(row.facts_json);
        if (isStringArray(parsedFacts)) facts = parsedFacts;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }

      // Text matching first checks the fields already in hand and only reads
      // memories/history for rows that still need them.
      let memories: string[] | null = null;
      let history: BroadcastHistoryEntry[] | null = null;
      if (queryTerms.length > 0) {
        const cheap = [row.name ?? '', row.phone_number ?? '', row.stage, row.notes ?? '', ...facts]
          .join(' ')
          .toLowerCase();
        let matched = queryTerms.some((term) => cheap.includes(term));
        if (!matched) {
          memories = db
            .query<unknown, [string, string]>('SELECT content FROM contact_memories WHERE jid = ? AND brand_id = ? ORDER BY created_at DESC LIMIT 10')
            .all(row.chat_id, brandId)
            .map(memoryRow => readSqliteText(readSqliteRow(memoryRow), 'content'));
          history = getConversationContext(row.chat_id);
          const rich = [...memories, ...history.map(entry => entry.text)].join(' ').toLowerCase();
          const inferredName = resolveBroadcastName(row.name, history).name.toLowerCase();
          matched = queryTerms.some((term) => rich.includes(term) || inferredName.includes(term));
        }
        if (!matched) continue;
      }
      memories ??= db
        .query<unknown, [string, string]>('SELECT content FROM contact_memories WHERE jid = ? AND brand_id = ? ORDER BY created_at DESC LIMIT 10')
        .all(row.chat_id, brandId)
        .map(memoryRow => readSqliteText(readSqliteRow(memoryRow), 'content'));
      history ??= getConversationContext(row.chat_id);

      const lastActivity = row.max_msg_ts ?? row.last_timestamp ?? undefined;
      const identity = resolveBroadcastName(row.name, history);
      results.push({
        chatId: row.chat_id,
        ...identity,
        nameConfidence: identity.nameSource === "inferred_from_chat" ? 0.85 : identity.nameSource === "contact" ? 0.65 : 0,
        lastSnippet: history.findLast(entry => entry.role === "customer")?.text.slice(0, 160),
        ...(row.phone_number ? { phoneNumber: row.phone_number } : {}),
        stage: row.stage,
        facts,
        ...(row.preferred_tone ? { preferredTone: row.preferred_tone } : {}),
        ...(row.notes ? { notes: row.notes } : {}),
        memories,
        messageCount: row.msg_count,
        ...(lastActivity !== undefined ? { lastMessageAtMs: lastActivity } : {}),
        lastInboundAtMs: row.last_inbound_ts,
      });

      if (results.length >= limit) break;
    }
    if (rows.length < batchLimit) break;
  }

  return results;
}
