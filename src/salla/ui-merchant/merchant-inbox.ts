/**
 * The cockpit's inbox tab (docs/salla/04 §3.2): drafts waiting for the merchant, chats handed to a
 * person, and the customer's Salla orders beside a draft.
 *
 * Reads come from the merchant's own account database, opened read-only, so the host never changes
 * a chat. The tenant comes from the session, and the draft id in the path is looked up only in that
 * tenant's database: another merchant's draft id finds nothing and answers 404.
 *
 * Approving, editing and handing a chat to a person happen in the merchant's account process, which
 * owns the send ledger; the host hands those actions over once the tenant bridge lands.
 */
import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import type { SallaControlStore } from '../db/repository';
import type { SallaTenantStores } from '../tenant-stores';
import type { MerchantEnv } from './merchant-api';

export const INBOX_FILTERS = ['drafts', 'human', 'all'] as const;
export type InboxFilter = typeof INBOX_FILTERS[number];
const LIMIT = 50;
const DRAFT_ID = /^[A-Za-z0-9_:.-]{1,128}$/;

export interface InboxDraft {
  id: string;
  chatId: string;
  customerPhone: string | null;
  customerMessage: string;
  proposedReply: string;
  createdAtMs: number;
}

export interface InboxChat {
  chatId: string;
  name: string;
  customerPhone: string | null;
  lastMessage: string | null;
  lastMessageAtMs: number | null;
  mode: string;
}

/** `+9665…` for a direct WhatsApp chat id; null for a group or anything else. */
export function phoneOfChat(chatId: string): string | null {
  const match = /^(\d{8,15})@s\.whatsapp\.net$/.exec(chatId);
  return match ? `+${match[1]}` : null;
}

function hasTables(db: Database, ...names: string[]): boolean {
  const found = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  return names.every((name) => found.has(name));
}

interface DraftRow { id: string; chat_id: string; incoming_text: string; proposed_reply: string; created_at: number }
interface ChatRow { id: string; name: string; last_message: string | null; last_timestamp: number | null; agent_mode: string | null }

const draftOf = (row: DraftRow): InboxDraft => ({
  id: row.id, chatId: row.chat_id, customerPhone: phoneOfChat(row.chat_id),
  customerMessage: row.incoming_text, proposedReply: row.proposed_reply, createdAtMs: row.created_at,
});

const chatOf = (row: ChatRow): InboxChat => ({
  chatId: row.id, name: row.name, customerPhone: phoneOfChat(row.id),
  lastMessage: row.last_message, lastMessageAtMs: row.last_timestamp, mode: row.agent_mode ?? 'autopilot',
});

function readInbox(db: Database, filter: InboxFilter): { drafts: InboxDraft[]; chats: InboxChat[] } {
  if (!hasTables(db, 'drafts', 'chats')) return { drafts: [], chats: [] };
  if (filter === 'drafts') {
    const rows = db.query<DraftRow, [number]>(`SELECT id, chat_id, incoming_text, proposed_reply, created_at FROM drafts
      WHERE status = 'pending' ORDER BY created_at DESC LIMIT ?`).all(LIMIT);
    return { drafts: rows.map(draftOf), chats: [] };
  }
  const where = filter === 'human' ? "AND agent_mode = 'human'" : '';
  const rows = db.query<ChatRow, [number]>(`SELECT id, name, last_message, last_timestamp, agent_mode FROM chats
    WHERE is_group = 0 ${where} ORDER BY COALESCE(last_timestamp, 0) DESC LIMIT ?`).all(LIMIT);
  return { drafts: [], chats: rows.map(chatOf) };
}

export function registerMerchantInbox(api: Hono<MerchantEnv>, deps: { store: SallaControlStore; tenants: SallaTenantStores }): void {
  api.get('/inbox', (c) => {
    const tenant = c.get('sallaTenant');
    const filter = INBOX_FILTERS.find((value) => value === (c.req.query('filter') ?? 'drafts'));
    if (!filter) return c.json({ error: 'invalid_filter' }, 400);
    const empty = { drafts: [], chats: [] };
    return c.json({ filter, ...deps.tenants.readMainDatabase(tenant.merchantId, (db) => readInbox(db, filter), empty) });
  });

  api.get('/inbox/drafts/:draftId', (c) => {
    const tenant = c.get('sallaTenant');
    const draftId = c.req.param('draftId');
    if (!DRAFT_ID.test(draftId)) return c.json({ error: 'not_found' }, 404);
    const draft = deps.tenants.readMainDatabase(tenant.merchantId, (db) => {
      if (!hasTables(db, 'drafts')) return undefined;
      const row = db.query<DraftRow, [string]>('SELECT id, chat_id, incoming_text, proposed_reply, created_at FROM drafts WHERE id = ?').get(draftId);
      return row ? draftOf(row) : undefined;
    }, undefined);
    if (!draft) return c.json({ error: 'not_found' }, 404);
    const phone = draft.customerPhone;
    const orders = phone ? deps.store.commerce.codsForPhone(tenant.merchantId, phone).map((row) => ({
      referenceId: row.referenceId, state: row.state, totalCents: row.totalCents, currency: row.currency, cod: true,
    })) : [];
    const cart = phone ? deps.store.commerce.scheduledCartForPhone(tenant.merchantId, phone) : undefined;
    return c.json({
      draft, orders,
      cart: cart ? { totalCents: cart.totalCents, currency: cart.currency, itemsSummary: cart.itemsSummary, checkoutUrl: cart.checkoutUrl } : null,
    });
  });
}
