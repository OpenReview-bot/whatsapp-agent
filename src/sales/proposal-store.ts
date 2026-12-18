/**
 * #462: the quotable artifact. A price that only exists as a chat bubble cannot be
 * accepted, declined, expired or paid against, so a proposal is a stored document with a
 * number, a version chain and a pricing status that decides whether it may be sent at all.
 *
 * Slice 1 of the issue: the store and the versioned numbering. Rendering, sending,
 * decisions and payments come in later slices and are not stubbed here.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sqliteTransaction } from '../domain/sqlite-values';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

export type ProposalStatus = 'draft' | 'sending' | 'sent' | 'accepted' | 'declined' | 'expired' | 'cancelled' | 'superseded';

/** Priced means every line has a server-resolved unit price; anything else blocks a send. */
export type ProposalPricingStatus = 'priced' | 'unpriced';

export interface ProposalItemInput {
  sku?: string;
  description: string;
  quantity: number;
  /** Absent until the catalog resolves a price. An unpriced line is a proposal that cannot be sent. */
  unitPriceCents?: number;
  discountPct?: number;
}

export interface ProposalItem extends ProposalItemInput {
  id: string;
  position: number;
}

export interface SalesProposal {
  id: string;
  brandId: string;
  chatId: string;
  /** Human number, unique per brand and year: 2026-0001. */
  number: string;
  year: number;
  /** Starts at 1 and rises with each revision; the chain keeps every version. */
  version: number;
  supersedesId?: string;
  status: ProposalStatus;
  pricingStatus: ProposalPricingStatus;
  currency: string;
  /** Sum of the priced lines only; a proposal with an unpriced line has no sendable total. */
  totalCents: number;
  validUntil?: number;
  deliveredMessageId?: string;
  decidedAt?: number;
  decisionReason?: string;
  createdAt: number;
  updatedAt: number;
  items: ProposalItem[];
}

/** The status machine. A proposal moves forward only along these edges. */
export const PROPOSAL_TRANSITIONS: Readonly<Record<ProposalStatus, readonly ProposalStatus[]>> = {
  draft: ['sending', 'cancelled'],
  sending: ['sent'],
  sent: ['accepted', 'declined', 'expired', 'superseded', 'cancelled'],
  accepted: [],
  declined: [],
  expired: [],
  cancelled: [],
  superseded: [],
};

function decodeItem(itemRow: unknown): ProposalItem {
  const item = asRecord(itemRow);
  const row: ProposalItem = {
    id: typeof item.id === 'string' ? item.id : '',
    position: typeof item.position === 'number' ? item.position : 0,
    description: typeof item.description === 'string' ? item.description : '',
    quantity: typeof item.quantity === 'number' ? item.quantity : 0,
  };
  if (typeof item.sku === 'string') row.sku = item.sku;
  if (typeof item.unit_price_cents === 'number') row.unitPriceCents = item.unit_price_cents;
  if (typeof item.discount_pct === 'number') row.discountPct = item.discount_pct;
  return row;
}

export class InvalidProposalError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'InvalidProposalError'; }
}

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const MAX_ITEMS = 50;
const MAX_VERSIONS = 50;
const DIRECT_CHAT = /^\d{5,20}@(?:s\.whatsapp\.net|lid)$/;
const BRAND = /^[A-Za-z0-9_-]{1,64}$/;

function proposalTime(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0 || now > Date.UTC(9999, 11, 31)) {
    throw new InvalidProposalError('invalid_time', 'Invalid proposal timestamp');
  }
}

/** Narrows a driver row to plain fields without asserting a shape the driver did not promise. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('proposal row is not an object');
  return Object.fromEntries(Object.entries(value));
}

const STATUSES = new Set<string>(['draft', 'sending', 'sent', 'accepted', 'declined', 'expired', 'cancelled', 'superseded']);
const PRICING_STATUSES = new Set<string>(['priced', 'unpriced']);

const isProposalStatus = (value: unknown): value is ProposalStatus => typeof value === 'string' && STATUSES.has(value);
const isPricingStatus = (value: unknown): value is ProposalPricingStatus =>
  typeof value === 'string' && PRICING_STATUSES.has(value);

const pricingStatusOf = (items: readonly ProposalItemInput[]): ProposalPricingStatus =>
  items.length > 0 && items.every((item) => typeof item.unitPriceCents === 'number') ? 'priced' : 'unpriced';

function totalOf(items: readonly ProposalItemInput[]): number {
  let sum = 0n;
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  for (const item of items) {
    if (item.unitPriceCents === undefined) continue;
    const gross = BigInt(item.unitPriceCents) * BigInt(item.quantity);
    const discount = (gross * BigInt(item.discountPct ?? 0) + 50n) / 100n;
    if (gross > limit) throw new InvalidProposalError('amount_overflow', 'Proposal line amount exceeds the safe range');
    sum += gross - discount;
    if (sum > limit) throw new InvalidProposalError('amount_overflow', 'Proposal total exceeds the safe range');
  }
  return Number(sum);
}

interface ProposalAuthority {
  verifyDelivery: (claim: Readonly<{ proposalId: string; brandId: string; chatId: string; messageId: string }>) => boolean;
  verifyDecision: (claim: Readonly<{ proposalId: string; brandId: string; chatId: string; messageId: string; decision: 'accepted' | 'declined' }>) => boolean;
}

export class ProposalStore {
  private readonly db: Database;
  private readonly authority?: ProposalAuthority;

  constructor({ dbPath = dataFilePath('salesPipeline'), authority }: { dbPath?: string; authority?: ProposalAuthority } = {}) {
    this.authority = authority;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath, { foreignKeys: true });
    migrateOwnedDatabase(this.db, 'sales.proposals', [
      { version: 1, name: 'proposal-store', up: (db) => {
        db.run(`
          CREATE TABLE IF NOT EXISTS sales_proposal_counters (
            brand_id TEXT NOT NULL,
            year INTEGER NOT NULL,
            last_number INTEGER NOT NULL,
            PRIMARY KEY (brand_id, year)
          )`);
        db.run(`
          CREATE TABLE IF NOT EXISTS sales_proposals (
            id TEXT PRIMARY KEY,
            brand_id TEXT NOT NULL,
            chat_id TEXT NOT NULL,
            number TEXT NOT NULL,
            year INTEGER NOT NULL,
            version INTEGER NOT NULL,
            supersedes_id TEXT,
            status TEXT NOT NULL,
            pricing_status TEXT NOT NULL,
            currency TEXT NOT NULL,
            total_cents INTEGER NOT NULL,
            valid_until INTEGER,
            delivered_message_id TEXT,
            decided_at INTEGER,
            decision_reason TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE (brand_id, number, version)
          )`);
        db.run(`
          CREATE TABLE IF NOT EXISTS sales_proposal_items (
            id TEXT PRIMARY KEY,
            proposal_id TEXT NOT NULL REFERENCES sales_proposals(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            sku TEXT,
            description TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            unit_price_cents INTEGER,
            discount_pct INTEGER,
            UNIQUE (proposal_id, position)
          )`);
        db.run('CREATE INDEX IF NOT EXISTS sales_proposals_by_brand ON sales_proposals (brand_id, created_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS sales_proposals_by_chat ON sales_proposals (brand_id, chat_id, created_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS sales_proposal_items_by_proposal ON sales_proposal_items (proposal_id, position)');
      } }
    ]);
  }

  /** Creates the first version of a proposal, numbered within its brand and year. */
  createDraft(input: {
    brandId: string; chatId: string; currency: string; items: readonly ProposalItemInput[];
    validUntil?: number; now?: number;
  }): SalesProposal {
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCIES.has(currency) ||
        new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits !== 2) {
      throw new InvalidProposalError('invalid_currency', 'A proposal needs a supported three-letter currency');
    }
    if (!BRAND.test(input.brandId) || !DIRECT_CHAT.test(input.chatId)) {
      throw new InvalidProposalError('invalid_scope', 'A proposal needs a brand and direct recipient');
    }
    this.validateItems(input.items);
    const now = input.now ?? Date.now();
    proposalTime(now);
    if (input.validUntil !== undefined) this.assertValidUntil(input.validUntil, now);
    const year = new Date(now).getUTCFullYear();
    return sqliteTransaction(this.db, 'immediate', () => {
      const counterRow = this.db.query('SELECT last_number FROM sales_proposal_counters WHERE brand_id = ? AND year = ?')
        .get(input.brandId, year);
      const counter = counterRow === null ? undefined : asRecord(counterRow);
      const last = typeof counter?.last_number === 'number' ? counter.last_number : 0;
      const next = last + 1;
      if (!Number.isSafeInteger(next) || next < 1) throw new InvalidProposalError('counter_overflow', 'Proposal number exceeds the safe range');
      this.db.run(
        `INSERT INTO sales_proposal_counters (brand_id, year, last_number) VALUES (?, ?, ?)
         ON CONFLICT (brand_id, year) DO UPDATE SET last_number = excluded.last_number`,
        [input.brandId, year, next]
      );
      const id = randomUUID();
      const number = `${year}-${String(next).padStart(4, '0')}`;
      this.insertProposal({ id, brandId: input.brandId, chatId: input.chatId, number, year, version: 1,
        status: 'draft', currency, items: input.items, now, ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}) });
      return this.requireProposal(input.brandId, id);
    });
  }

  /**
   * A revision is a new version of the same number: the old one becomes superseded, so a
   * customer holding version 1 can see exactly what version 2 changed. An accepted or
   * declined proposal cannot be revised - it is a decision, not a draft.
   */
  revise(brandId: string, proposalId: string, items: readonly ProposalItemInput[], now = Date.now()): SalesProposal {
    this.validateItems(items);
    proposalTime(now);
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.requireCurrentTime(brandId, proposalId, now);
      if (current.status === 'superseded') throw new InvalidProposalError('stale_version', 'Only the latest proposal can be revised');
      if (current.status !== 'draft' && current.status !== 'sent') {
        throw new InvalidProposalError('closed', `A ${current.status} proposal cannot be revised`);
      }
      if (current.validUntil !== undefined) this.assertValidUntil(current.validUntil, now);
      if (current.version >= MAX_VERSIONS) throw new InvalidProposalError('version_limit', 'Proposal version limit reached');
      this.db.run("UPDATE sales_proposals SET status = 'superseded', updated_at = ? WHERE brand_id = ? AND id = ?", [now, brandId, proposalId]);
      const id = randomUUID();
      this.insertProposal({ id, brandId: current.brandId, chatId: current.chatId, number: current.number,
        year: current.year, version: current.version + 1, supersedesId: current.id, status: 'draft',
        currency: current.currency, items, now, ...(current.validUntil !== undefined ? { validUntil: current.validUntil } : {}) });
      return this.requireProposal(brandId, id);
    });
  }

  transition(brandId: string, proposalId: string, to: ProposalStatus, now = Date.now()): SalesProposal {
    proposalTime(now);
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.requireCurrentTime(brandId, proposalId, now);
      this.assertTransition(current.status, to);
      if (to === 'sent' || to === 'accepted' || to === 'declined' || to === 'superseded') {
        throw new InvalidProposalError('specialized_transition', 'This transition requires its dedicated operation');
      }
      if (to === 'sending') {
        if (current.pricingStatus !== 'priced') {
          throw new InvalidProposalError('unpriced', 'Every line needs a price before a proposal can be sent');
        }
        if (current.validUntil !== undefined) this.assertValidUntil(current.validUntil, now);
        if (!this.authority) throw new InvalidProposalError('delivery_unavailable', 'Proposal delivery is not enabled');
      }
      this.db.run('UPDATE sales_proposals SET status = ?, updated_at = ? WHERE brand_id = ? AND id = ?', [to, now, brandId, proposalId]);
      return this.requireProposal(brandId, proposalId);
    });
  }

  /** For a trusted future delivery adapter, never exposed as an HTTP write. */
  recordDelivery(brandId: string, proposalId: string, messageId: string, now = Date.now()): SalesProposal {
    proposalTime(now);
    if (!/^[A-Za-z0-9._:+/=-]{1,200}$/.test(messageId)) {
      throw new InvalidProposalError('invalid_receipt', 'A valid provider receipt is required');
    }
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.requireCurrentTime(brandId, proposalId, now);
      this.assertTransition(current.status, 'sent');
      if (this.authority?.verifyDelivery({ proposalId, brandId, chatId: current.chatId, messageId }) !== true) {
        throw new InvalidProposalError('unverified_receipt', 'Proposal delivery was not verified');
      }
      this.db.run("UPDATE sales_proposals SET status = 'sent', delivered_message_id = ?, updated_at = ? WHERE brand_id = ? AND id = ?",
        [messageId, now, brandId, proposalId]);
      return this.requireProposal(brandId, proposalId);
    });
  }

  /** Future recipient-facing handlers must authenticate and bind the exact proposal version. */
  decide(brandId: string, proposalId: string, decision: 'accepted' | 'declined', reason?: string, now = Date.now()): SalesProposal {
    proposalTime(now);
    return sqliteTransaction(this.db, 'immediate', () => {
      const current = this.requireCurrentTime(brandId, proposalId, now);
      if (current.status !== 'sent' || !current.deliveredMessageId) {
        throw new InvalidProposalError('not_sent', 'A proposal can only be decided once it has been sent and recorded');
      }
      if (current.validUntil !== undefined) this.assertValidUntil(current.validUntil, now);
      if (decision !== 'accepted' && decision !== 'declined') {
        throw new InvalidProposalError('invalid_decision', 'Invalid proposal decision');
      }
      if (this.authority?.verifyDecision({ proposalId, brandId, chatId: current.chatId, messageId: current.deliveredMessageId, decision }) !== true) {
        throw new InvalidProposalError('unverified_decision', 'Proposal decision was not verified');
      }
      this.db.run(
        'UPDATE sales_proposals SET status = ?, decided_at = ?, decision_reason = ?, updated_at = ? WHERE brand_id = ? AND id = ?',
        [decision, now, reason?.slice(0, 300) || null, now, brandId, proposalId],
      );
      return this.requireProposal(brandId, proposalId);
    });
  }

  getProposal(brandId: string, proposalId: string): SalesProposal | undefined {
    const row = this.db.query('SELECT * FROM sales_proposals WHERE brand_id = ? AND id = ?').get(brandId, proposalId);
    return row ? this.decode(row) : undefined;
  }

  versions(brandId: string, number: string): SalesProposal[] {
    return this.db.query('SELECT * FROM sales_proposals WHERE brand_id = ? AND number = ? ORDER BY version LIMIT ?')
      .all(brandId, number, MAX_VERSIONS)
      .map((row) => this.decode(row));
  }

  listProposals(brandId: string, limit = 50): SalesProposal[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new InvalidProposalError('invalid_limit', 'Invalid proposal list size');
    return this.db.query('SELECT * FROM sales_proposals WHERE brand_id = ? ORDER BY created_at DESC, number DESC, version DESC LIMIT ?')
      .all(brandId, limit)
      .map((row) => this.decode(row));
  }

  private assertValidUntil(validUntil: number, now: number): void {
    proposalTime(validUntil);
    if (validUntil <= now) throw new InvalidProposalError('expired', 'Proposal validity has expired');
  }

  private assertTransition(from: ProposalStatus, to: ProposalStatus): void {
    if (!PROPOSAL_TRANSITIONS[from].includes(to)) {
      throw new InvalidProposalError('illegal_transition',
        `A ${from} proposal cannot become ${to}; legal next: ${PROPOSAL_TRANSITIONS[from].join(', ') || 'none'}`);
    }
  }

  close(): void {
    this.db.close();
  }

  private validateItems(items: readonly ProposalItemInput[]): void {
    if (items.length === 0 || items.length > MAX_ITEMS) throw new InvalidProposalError('invalid_items', 'A proposal needs at least one line and at most 50');
    for (const item of items) {
      if (!item.description.trim() || item.description.length > 500 || (item.sku !== undefined && item.sku.length > 120)) {
        throw new InvalidProposalError('invalid_item', 'Every line needs a bounded description and SKU');
      }
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
        throw new InvalidProposalError('invalid_item', 'Every line needs a whole quantity of at least 1');
      }
      if (item.unitPriceCents !== undefined && (!Number.isSafeInteger(item.unitPriceCents) || item.unitPriceCents < 0)) {
        throw new InvalidProposalError('invalid_item', 'A unit price must be a whole number of cents');
      }
      if (item.discountPct !== undefined && (!Number.isSafeInteger(item.discountPct) || item.discountPct < 0 || item.discountPct > 100)) {
        throw new InvalidProposalError('invalid_item', 'A discount must be a whole percentage between 0 and 100');
      }
    }
  }

  private insertProposal(input: {
    id: string; brandId: string; chatId: string; number: string; year: number; version: number;
    supersedesId?: string; status: ProposalStatus; currency: string; items: readonly ProposalItemInput[];
    now: number; validUntil?: number;
  }): void {
    this.db.run(
      `INSERT INTO sales_proposals
         (id, brand_id, chat_id, number, year, version, supersedes_id, status, pricing_status, currency,
          total_cents, valid_until, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.brandId, input.chatId, input.number, input.year, input.version, input.supersedesId ?? null,
        input.status, pricingStatusOf(input.items), input.currency, totalOf(input.items),
        input.validUntil ?? null, input.now, input.now,
      ]
    );
    input.items.forEach((item, position) => {
      this.db.run(
        `INSERT INTO sales_proposal_items
           (id, proposal_id, position, sku, description, quantity, unit_price_cents, discount_pct)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(), input.id, position, item.sku ?? null, item.description.trim(), item.quantity,
          item.unitPriceCents ?? null, item.discountPct ?? null,
        ]
      );
    });
  }

  private requireCurrentTime(brandId: string, proposalId: string, now: number): SalesProposal {
    const proposal = this.requireProposal(brandId, proposalId);
    if (now < proposal.updatedAt) throw new InvalidProposalError('invalid_time', 'Cannot backdate a proposal change');
    return proposal;
  }

  private requireProposal(brandId: string, proposalId: string): SalesProposal {
    const proposal = this.getProposal(brandId, proposalId);
    if (!proposal) throw new InvalidProposalError('not_found', 'Proposal not found');
    return proposal;
  }

  private decode(row: unknown): SalesProposal {
    const rec = asRecord(row);
    const text = (key: string): string => (typeof rec[key] === 'string' ? rec[key] : '');
    const num = (key: string): number => (typeof rec[key] === 'number' ? rec[key] : 0);
    const optionalText = (key: string): string | undefined => (typeof rec[key] === 'string' ? rec[key] : undefined);
    const optionalNum = (key: string): number | undefined => (typeof rec[key] === 'number' ? rec[key] : undefined);
    const status = rec.status;
    const pricingStatus = rec.pricing_status;
    if (!isProposalStatus(status)) throw new Error('proposal row has an unknown status');
    if (!isPricingStatus(pricingStatus)) throw new Error('proposal row has an unknown pricing status');
    const items = this.db.query('SELECT * FROM sales_proposal_items WHERE proposal_id = ? ORDER BY position')
      .all(text('id'))
      .map(decodeItem);
    return {
      id: text('id'),
      brandId: text('brand_id'),
      chatId: text('chat_id'),
      number: text('number'),
      year: num('year'),
      version: num('version'),
      ...(optionalText('supersedes_id') ? { supersedesId: optionalText('supersedes_id') } : {}),
      status,
      pricingStatus,
      currency: text('currency'),
      totalCents: num('total_cents'),
      ...(optionalNum('valid_until') !== undefined ? { validUntil: optionalNum('valid_until') } : {}),
      ...(optionalText('delivered_message_id') ? { deliveredMessageId: optionalText('delivered_message_id') } : {}),
      ...(optionalNum('decided_at') !== undefined ? { decidedAt: optionalNum('decided_at') } : {}),
      ...(optionalText('decision_reason') ? { decisionReason: optionalText('decision_reason') } : {}),
      createdAt: num('created_at'),
      updatedAt: num('updated_at'),
      items,
    };
  }
}
