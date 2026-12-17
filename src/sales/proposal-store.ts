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
  sending: ['sent', 'draft', 'cancelled'],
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

const CURRENCY = /^[A-Z]{3}$/;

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

const totalOf = (items: readonly ProposalItemInput[]): number => items.reduce((sum, item) => {
  if (typeof item.unitPriceCents !== 'number') return sum;
  const gross = item.unitPriceCents * item.quantity;
  const discount = Math.round(gross * (item.discountPct ?? 0) / 100);
  return sum + gross - discount;
}, 0);

export class ProposalStore {
  private readonly db: Database;

  constructor({ dbPath = dataFilePath('salesPipeline') }: { dbPath?: string } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openDatabase(dbPath);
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
            proposal_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            sku TEXT,
            description TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            unit_price_cents INTEGER,
            discount_pct INTEGER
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
    if (!CURRENCY.test(currency)) throw new InvalidProposalError('invalid_currency', 'A proposal needs a three-letter currency');
    this.validateItems(input.items);
    const now = input.now ?? Date.now();
    const year = new Date(now).getUTCFullYear();
    return sqliteTransaction(this.db, 'immediate', () => {
      const counterRow = this.db.query('SELECT last_number FROM sales_proposal_counters WHERE brand_id = ? AND year = ?')
        .get(input.brandId, year);
      const counter = counterRow === null ? undefined : asRecord(counterRow);
      const last = typeof counter?.last_number === 'number' ? counter.last_number : 0;
      const next = last + 1;
      this.db.run(
        `INSERT INTO sales_proposal_counters (brand_id, year, last_number) VALUES (?, ?, ?)
         ON CONFLICT (brand_id, year) DO UPDATE SET last_number = excluded.last_number`,
        [input.brandId, year, next]
      );
      const id = randomUUID();
      const number = `${year}-${String(next).padStart(4, '0')}`;
      this.insertProposal({ id, brandId: input.brandId, chatId: input.chatId, number, year, version: 1,
        status: 'draft', currency, items: input.items, now, ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}) });
      return this.requireProposal(id);
    });
  }

  /**
   * A revision is a new version of the same number: the old one becomes superseded, so a
   * customer holding version 1 can see exactly what version 2 changed. An accepted or
   * declined proposal cannot be revised - it is a decision, not a draft.
   */
  revise(proposalId: string, items: readonly ProposalItemInput[], now = Date.now()): SalesProposal {
    this.validateItems(items);
    const current = this.requireProposal(proposalId);
    if (current.status === 'accepted' || current.status === 'declined') {
      throw new InvalidProposalError('already_decided', `A ${current.status} proposal cannot be revised`);
    }
    if (current.status === 'cancelled' || current.status === 'expired') {
      throw new InvalidProposalError('closed', `A ${current.status} proposal cannot be revised`);
    }
    return sqliteTransaction(this.db, 'immediate', () => {
      if (current.status !== 'superseded') {
        this.db.run("UPDATE sales_proposals SET status = 'superseded', updated_at = ? WHERE id = ?", [now, proposalId]);
      }
      const id = randomUUID();
      this.insertProposal({ id, brandId: current.brandId, chatId: current.chatId, number: current.number,
        year: current.year, version: current.version + 1, supersedesId: current.id, status: 'draft',
        currency: current.currency, items, now, ...(current.validUntil !== undefined ? { validUntil: current.validUntil } : {}) });
      return this.requireProposal(id);
    });
  }

  /** Moves a proposal one legal step. Anything else is refused with the edges that are legal. */
  transition(proposalId: string, to: ProposalStatus, now = Date.now()): SalesProposal {
    const current = this.requireProposal(proposalId);
    if (!PROPOSAL_TRANSITIONS[current.status].includes(to)) {
      throw new InvalidProposalError('illegal_transition',
        `A ${current.status} proposal cannot become ${to}; legal next: ${PROPOSAL_TRANSITIONS[current.status].join(', ') || 'none'}`);
    }
    // The pricing gate lives here, where every send has to pass, not in the caller.
    if (to === 'sending' && current.pricingStatus !== 'priced') {
      throw new InvalidProposalError('unpriced', 'Every line needs a price before a proposal can be sent');
    }
    this.db.run('UPDATE sales_proposals SET status = ?, updated_at = ? WHERE id = ?', [to, now, proposalId]);
    return this.requireProposal(proposalId);
  }

  /** Accepting or declining is only possible from sent, and records when and why. */
  decide(proposalId: string, decision: 'accepted' | 'declined', reason?: string, now = Date.now()): SalesProposal {
    const current = this.requireProposal(proposalId);
    if (current.status !== 'sent') {
      throw new InvalidProposalError('not_sent', `A proposal can only be decided once it has been sent (it is ${current.status})`);
    }
    this.db.run(
      'UPDATE sales_proposals SET status = ?, decided_at = ?, decision_reason = ?, updated_at = ? WHERE id = ?',
      [decision, now, reason ? reason.slice(0, 300) : null, now, proposalId]
    );
    return this.requireProposal(proposalId);
  }

  getProposal(proposalId: string): SalesProposal | undefined {
    const row = this.db.query('SELECT * FROM sales_proposals WHERE id = ?').get(proposalId);
    return row ? this.decode(row) : undefined;
  }

  /** The whole chain for one number, oldest version first. */
  versions(brandId: string, number: string): SalesProposal[] {
    return this.db.query('SELECT * FROM sales_proposals WHERE brand_id = ? AND number = ? ORDER BY version')
      .all(brandId, number)
      .map((row) => this.decode(row));
  }

  listProposals(brandId: string, limit = 100): SalesProposal[] {
    return this.db.query('SELECT * FROM sales_proposals WHERE brand_id = ? ORDER BY created_at DESC, number DESC LIMIT ?')
      .all(brandId, limit)
      .map((row) => this.decode(row));
  }

  close(): void {
    this.db.close();
  }

  private validateItems(items: readonly ProposalItemInput[]): void {
    if (items.length === 0) throw new InvalidProposalError('no_items', 'A proposal needs at least one line');
    for (const item of items) {
      if (!item.description.trim()) throw new InvalidProposalError('invalid_item', 'Every line needs a description');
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

  private requireProposal(proposalId: string): SalesProposal {
    const proposal = this.getProposal(proposalId);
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
