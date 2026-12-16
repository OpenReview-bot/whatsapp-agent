import type { Database } from 'bun:sqlite';
import { scrubCredentials } from './learning-memory';
import { neutralizeUntrustedInlineText } from '../ai/context-tiers';
import { isRecord } from './sqlite-values';
import type { ChatMessage } from './types';
import { runMigrations } from '../persistence/sqlite/migrations';

export type GraphEntityKind = 'customer' | 'company' | 'order' | 'ticket';
export type GraphRelation = 'works_at' | 'placed' | 'opened' | 'related_to';

export interface GraphEntity {
  id: string;
  brandId: string;
  kind: GraphEntityKind;
  externalKey: string;
  label: string;
  summary?: string;
  metadata: Record<string, unknown>;
  updatedAt: number;
}

export interface GraphEdge {
  brandId: string;
  sourceId: string;
  targetId: string;
  relation: GraphRelation;
  weight: number;
  updatedAt: number;
}

export interface PreResolvedContext {
  brandId: string;
  chatId: string;
  customer?: GraphEntity;
  company?: GraphEntity;
  latestOrder?: GraphEntity;
  latestTicket?: GraphEntity;
  hotFacts: string[];
  summaryText: string;
  resolvedAt: number;
}

export interface Bounded1HopContext {
  chatId: string;
  customer?: GraphEntity;
  company?: GraphEntity;
  latestOrder?: GraphEntity;
  latestTicket?: GraphEntity;
  latestFacts: string[];
  recentMessages: ChatMessage[];
  preResolvedSummary: string;
  resolvedAt?: number;
}

export interface Bounded1HopOptions {
  brandId?: string;
  maxMessages?: number;
  maxFacts?: number;
  asOfTimestamp?: number;
}

const COMPANY_PATTERN =
  /(?:شركة|مؤسسة|مجموعة|company|corp(?:oration)?|inc\.?|ltd\.?)\s+([\p{L}\p{N}][\p{L}\p{N}\s._-]{1,40})/iu;
const ORDER_PATTERN =
  /(?:#ORD[-_]?(\d{2,10})|طلب\s*(?:رقم|#)?\s*(\d{2,10})|أوردر\s*(?:رقم|#)?\s*(\d{2,10})|order\s*(?:#|no\.?|number)?\s*(\d{2,10}))/iu;
const TICKET_PATTERN =
  /(?:#TKT[-_]?(\d{2,10})|(?:تذكرة|شكوى|بلاغ)\s*(?:رقم|#)?\s*(\d{2,10})|ticket\s*(?:#|no\.?|number)?\s*(\d{2,10}))/iu;

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function safeMetadata(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  const parsed = parseJsonSafe(raw);
  return isRecord(parsed) ? parsed : {};
}

function safeStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const parsed = parseJsonSafe(raw);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function isGraphEntity(value: unknown): value is GraphEntity {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.brandId === 'string' &&
    (value.kind === 'customer' || value.kind === 'company' || value.kind === 'order' || value.kind === 'ticket') &&
    typeof value.externalKey === 'string' &&
    typeof value.label === 'string' &&
    typeof value.updatedAt === 'number'
  );
}

function rowToEntity(row: unknown): GraphEntity | undefined {
  if (!isRecord(row)) return undefined;
  const { id, brand_id, kind, external_key, label, summary, metadata_json, updated_at } = row;
  if (
    typeof id !== 'string' ||
    typeof brand_id !== 'string' ||
    (kind !== 'customer' && kind !== 'company' && kind !== 'order' && kind !== 'ticket') ||
    typeof external_key !== 'string' ||
    typeof label !== 'string' ||
    typeof updated_at !== 'number'
  ) {
    return undefined;
  }
  return {
    id,
    brandId: brand_id,
    kind,
    externalKey: external_key,
    label,
    summary: typeof summary === 'string' ? summary : undefined,
    metadata: safeMetadata(metadata_json),
    updatedAt: updated_at
  };
}

function cleanLabel(raw: string, maxLen = 80): string {
  return scrubCredentials(raw.trim().replace(/\s+/g, ' ')).slice(0, maxLen);
}

/**
 * Kumo-inspired 1-Hop Entity Graph & Pre-Resolved Ingest Store.
 * Keeps customer -> company -> orders/tickets links newest-first with O(1) lookup.
 */
function parsePreResolvedEntity(raw: unknown): GraphEntity | undefined {
  if (typeof raw !== 'string') return undefined;
  const parsed = parseJsonSafe(raw);
  return isGraphEntity(parsed) ? parsed : undefined;
}

export class EntityGraphStore {
  constructor(private readonly db: Database) {
    runMigrations(this.db, 'memory.entity_graph', [{ version: 1, name: 'baseline', up: () => {
      db.run(`
        CREATE TABLE IF NOT EXISTS kg_entities (
          id TEXT NOT NULL,
          brand_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('customer', 'company', 'order', 'ticket')),
          external_key TEXT NOT NULL,
          label TEXT NOT NULL,
          summary TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (brand_id, id)
        );
      `);
      db.run(
        'CREATE INDEX IF NOT EXISTS idx_kg_entities_lookup ON kg_entities(brand_id, kind, updated_at DESC);'
      );
      db.run(`
        CREATE TABLE IF NOT EXISTS kg_edges (
          brand_id TEXT NOT NULL,
          source_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          relation TEXT NOT NULL CHECK (relation IN ('works_at', 'placed', 'opened', 'related_to')),
          weight REAL NOT NULL DEFAULT 1.0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (brand_id, source_id, target_id, relation)
        );
      `);
      db.run(
        'CREATE INDEX IF NOT EXISTS idx_kg_edges_source ON kg_edges(brand_id, source_id, relation, updated_at DESC);'
      );
      db.run(`
        CREATE TABLE IF NOT EXISTS chat_pre_resolved_context (
          brand_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          customer_entity_id TEXT,
          company_entity_id TEXT,
          summary_text TEXT NOT NULL DEFAULT '',
          hot_facts_json TEXT NOT NULL DEFAULT '[]',
          latest_order_json TEXT,
          latest_ticket_json TEXT,
          resolved_at INTEGER NOT NULL,
          PRIMARY KEY (brand_id, chat_id)
        );
      `);
    } }]);
  }

  upsertEntity(input: {
    brandId?: string;
    id: string;
    kind: GraphEntityKind;
    externalKey: string;
    label: string;
    summary?: string;
    metadata?: Record<string, unknown>;
    updatedAt?: number;
  }): GraphEntity {
    const brandId = input.brandId ?? 'default';
    const updatedAt = input.updatedAt ?? Date.now();
    const label = cleanLabel(input.label);
    const summary = input.summary ? cleanLabel(input.summary, 240) : undefined;
    const metadataJson = JSON.stringify(input.metadata ?? {});
    this.db.run(
      `INSERT INTO kg_entities (id, brand_id, kind, external_key, label, summary, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(brand_id, id) DO UPDATE SET
         label = excluded.label,
         summary = COALESCE(excluded.summary, kg_entities.summary),
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at;`,
      [input.id, brandId, input.kind, input.externalKey, label, summary ?? null, metadataJson, updatedAt]
    );
    return {
      id: input.id,
      brandId,
      kind: input.kind,
      externalKey: input.externalKey,
      label,
      summary,
      metadata: input.metadata ?? {},
      updatedAt
    };
  }

  linkEntities(input: {
    brandId?: string;
    sourceId: string;
    targetId: string;
    relation: GraphRelation;
    weight?: number;
    updatedAt?: number;
  }): void {
    const brandId = input.brandId ?? 'default';
    const updatedAt = input.updatedAt ?? Date.now();
    const weight = input.weight ?? 1.0;
    this.db.run(
      `INSERT INTO kg_edges (brand_id, source_id, target_id, relation, weight, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(brand_id, source_id, target_id, relation) DO UPDATE SET
         weight = excluded.weight,
         updated_at = excluded.updated_at;`,
      [brandId, input.sourceId, input.targetId, input.relation, weight, updatedAt]
    );
  }

  getEntity(brandId: string, id: string): GraphEntity | undefined {
    const row = this.db.query('SELECT * FROM kg_entities WHERE brand_id = ? AND id = ? LIMIT 1;').get(brandId, id);
    return rowToEntity(row);
  }

  getLatestNeighbor(
    brandId: string,
    sourceId: string,
    relation: GraphRelation,
    asOfTimestamp?: number
  ): GraphEntity | undefined {
    const hasCutoff = typeof asOfTimestamp === 'number' && Number.isFinite(asOfTimestamp);
    const row = hasCutoff
      ? this.db
          .query(
            `SELECT e.* FROM kg_edges g
             INNER JOIN kg_entities e ON e.brand_id = g.brand_id AND e.id = g.target_id
             WHERE g.brand_id = ? AND g.source_id = ? AND g.relation = ? AND e.updated_at <= ?
             ORDER BY g.updated_at DESC LIMIT 1;`
          )
          .get(brandId, sourceId, relation, asOfTimestamp)
      : this.db
          .query(
            `SELECT e.* FROM kg_edges g
             INNER JOIN kg_entities e ON e.brand_id = g.brand_id AND e.id = g.target_id
             WHERE g.brand_id = ? AND g.source_id = ? AND g.relation = ?
             ORDER BY g.updated_at DESC LIMIT 1;`
          )
          .get(brandId, sourceId, relation);
    return rowToEntity(row);
  }

  /**
   * Pre-computes and persists 1-hop entity links & summary at ingest time
   * so Autopilot/Copilot reads them in O(1) without search overhead.
   */
  preResolveAtIngest(input: {
    brandId?: string;
    chatId: string;
    senderName?: string;
    text: string;
    timestamp?: number;
    hotFacts?: string[];
  }): PreResolvedContext {
    const brandId = input.brandId ?? 'default';
    const ts = input.timestamp ?? Date.now();
    const customerId = `customer:${input.chatId}`;
    const customerLabel = cleanLabel(input.senderName || input.chatId.split('@')[0] || input.chatId);

    const customer = this.upsertEntity({
      brandId,
      id: customerId,
      kind: 'customer',
      externalKey: input.chatId,
      label: customerLabel,
      updatedAt: ts
    });

    const cleanText = scrubCredentials(input.text || '');
    const companyMatch = cleanText.match(COMPANY_PATTERN);
    if (companyMatch?.[1]) {
      const companyName = cleanLabel(companyMatch[1].split(/[،,.\n!?]/)[0] ?? companyMatch[1], 60);
      if (companyName.length >= 2) {
        const companyId = `company:${companyName.toLowerCase()}`;
        this.upsertEntity({
          brandId,
          id: companyId,
          kind: 'company',
          externalKey: companyName.toLowerCase(),
          label: companyName,
          updatedAt: ts
        });
        this.linkEntities({ brandId, sourceId: customerId, targetId: companyId, relation: 'works_at', updatedAt: ts });
      }
    }

    const orderMatch = cleanText.match(ORDER_PATTERN);
    const orderNum = orderMatch?.[1] || orderMatch?.[2] || orderMatch?.[3] || orderMatch?.[4];
    if (orderNum) {
      const orderId = `order:${orderNum}`;
      this.upsertEntity({
        brandId,
        id: orderId,
        kind: 'order',
        externalKey: orderNum,
        label: `Order #${orderNum}`,
        summary: cleanLabel(cleanText, 120),
        updatedAt: ts
      });
      this.linkEntities({ brandId, sourceId: customerId, targetId: orderId, relation: 'placed', updatedAt: ts });
    }

    const ticketMatch = cleanText.match(TICKET_PATTERN);
    const ticketNum = ticketMatch?.[1] || ticketMatch?.[2] || ticketMatch?.[3];
    if (ticketNum) {
      const ticketId = `ticket:${ticketNum}`;
      this.upsertEntity({
        brandId,
        id: ticketId,
        kind: 'ticket',
        externalKey: ticketNum,
        label: `Ticket #${ticketNum}`,
        summary: cleanLabel(cleanText, 120),
        updatedAt: ts
      });
      this.linkEntities({ brandId, sourceId: customerId, targetId: ticketId, relation: 'opened', updatedAt: ts });
    }

    const company = this.getLatestNeighbor(brandId, customerId, 'works_at');
    const latestOrder = this.getLatestNeighbor(brandId, customerId, 'placed');
    const latestTicket = this.getLatestNeighbor(brandId, customerId, 'opened');
    const hotFacts = (input.hotFacts ?? [])
      .map((f) => cleanLabel(f, 140))
      .filter((f) => f.length > 0 && !f.includes('[REDACTED_CREDENTIAL]'))
      .slice(0, 3);

    const summaryParts = [`Customer: ${customer.label}`];
    if (company) summaryParts.push(`Company: ${company.label}`);
    if (latestOrder) summaryParts.push(`Latest Order: ${latestOrder.label}`);
    if (latestTicket) summaryParts.push(`Latest Ticket: ${latestTicket.label}`);
    const summaryText = summaryParts.join(' | ');

    this.db.run(
      `INSERT INTO chat_pre_resolved_context
        (brand_id, chat_id, customer_entity_id, company_entity_id, summary_text, hot_facts_json, latest_order_json, latest_ticket_json, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(brand_id, chat_id) DO UPDATE SET
         customer_entity_id = excluded.customer_entity_id,
         company_entity_id = COALESCE(excluded.company_entity_id, chat_pre_resolved_context.company_entity_id),
         summary_text = excluded.summary_text,
         hot_facts_json = CASE WHEN excluded.hot_facts_json = '[]' THEN chat_pre_resolved_context.hot_facts_json ELSE excluded.hot_facts_json END,
         latest_order_json = COALESCE(excluded.latest_order_json, chat_pre_resolved_context.latest_order_json),
         latest_ticket_json = COALESCE(excluded.latest_ticket_json, chat_pre_resolved_context.latest_ticket_json),
         resolved_at = excluded.resolved_at;`,
      [
        brandId,
        input.chatId,
        customer.id,
        company?.id ?? null,
        summaryText,
        JSON.stringify(hotFacts),
        latestOrder ? JSON.stringify(latestOrder) : null,
        latestTicket ? JSON.stringify(latestTicket) : null,
        ts
      ]
    );

    return {
      brandId,
      chatId: input.chatId,
      customer,
      company,
      latestOrder,
      latestTicket,
      hotFacts,
      summaryText,
      resolvedAt: ts
    };
  }

  getPreResolvedContext(brandId: string, chatId: string): PreResolvedContext | undefined {
    const row = this.db
      .query('SELECT * FROM chat_pre_resolved_context WHERE brand_id = ? AND chat_id = ? LIMIT 1;')
      .get(brandId, chatId);
    if (!isRecord(row)) return undefined;
    const customer =
      typeof row.customer_entity_id === 'string' ? this.getEntity(brandId, row.customer_entity_id) : undefined;
    const company =
      typeof row.company_entity_id === 'string' ? this.getEntity(brandId, row.company_entity_id) : undefined;
    return {
      brandId,
      chatId,
      customer,
      company,
      latestOrder: parsePreResolvedEntity(row.latest_order_json),
      latestTicket: parsePreResolvedEntity(row.latest_ticket_json),
      hotFacts: safeStringArray(row.hot_facts_json),
      summaryText: typeof row.summary_text === 'string' ? row.summary_text : '',
      resolvedAt: typeof row.resolved_at === 'number' ? row.resolved_at : 0
    };
  }

  /**
   * Kumo-inspired Bounded 1-Hop Context:
   * Fixed, newest-first context slice (last N messages + latest K facts + 1-hop customer/company/order/ticket).
   */
  getBounded1HopContext(
    chatId: string,
    sources: {
      getMessages: (chatId: string, limit: number, asOfTimestamp?: number) => ChatMessage[];
      getContactMemories: (brandId: string, jid: string, asOfTimestamp?: number) => Array<{ content: string; created_at: number }>;
      getDossier: (chatId: string, asOfTimestamp?: number) => { name?: string; facts?: string[] } | undefined;
    },
    options: Bounded1HopOptions = {}
  ): Bounded1HopContext {
    const brandId = options.brandId ?? 'default';
    const maxMessages = Math.max(1, Math.min(25, options.maxMessages ?? 10));
    const maxFacts = Math.max(1, Math.min(10, options.maxFacts ?? 3));
    const asOf = options.asOfTimestamp;

    const customerId = `customer:${chatId}`;
    const customer = this.getEntity(brandId, customerId);
    const company = this.getLatestNeighbor(brandId, customerId, 'works_at', asOf);
    const latestOrder = this.getLatestNeighbor(brandId, customerId, 'placed', asOf);
    const latestTicket = this.getLatestNeighbor(brandId, customerId, 'opened', asOf);

    const memories = sources.getContactMemories(brandId, chatId, asOf);
    const dossier = sources.getDossier(chatId, asOf);
    const combinedFacts = [
      ...memories.slice(-maxFacts).toReversed().map((m) => m.content),
      ...(dossier?.facts ?? []).slice(-maxFacts).toReversed()
    ];
    const latestFacts = Array.from(new Set(combinedFacts)).slice(0, maxFacts);
    const recentMessages = sources.getMessages(chatId, maxMessages, asOf);

    const preResolved = asOf === undefined ? this.getPreResolvedContext(brandId, chatId) : undefined;
    const parts: string[] = [];
    if (customer) parts.push(`Customer: ${customer.label}`);
    else if (dossier?.name) parts.push(`Customer: ${dossier.name}`);
    if (company) parts.push(`Company: ${company.label}`);
    if (latestOrder) parts.push(`Latest Order: ${latestOrder.label}`);
    if (latestTicket) parts.push(`Latest Ticket: ${latestTicket.label}`);

    return {
      chatId,
      customer,
      company,
      latestOrder,
      latestTicket,
      latestFacts,
      recentMessages,
      preResolvedSummary: preResolved?.summaryText || parts.join(' | '),
      resolvedAt: preResolved?.resolvedAt
    };
  }
}

export function formatBounded1HopContext(ctx: Bounded1HopContext): string {
  const lines: string[] = [];
  // #444: graph summaries/facts derive from customer conversations; neutralize.
  if (ctx.preResolvedSummary) {
    lines.push(`[1-Hop Entity Graph]: ${neutralizeUntrustedInlineText(ctx.preResolvedSummary)}`);
  }
  if (ctx.latestFacts.length > 0) {
    lines.push(`[Latest ${ctx.latestFacts.length} Facts]: ${ctx.latestFacts.map((f) => neutralizeUntrustedInlineText(f)).join(' ; ')}`);
  }
  return lines.join('\n');
}
