import { defaultArabicNormalizer } from '../domain/arabic-normalizer';
import { resolveSender } from '../domain/sender-resolution';
import { LID_JID } from '../identity/contact-directory-types';
import type { MemoryStore } from '../domain/memory-store';
import type {
  ChatMessage,
  ChatSummary,
  ContactDossier,
  ContactStage,
  ConversationStatus,
  SenderChatActivity,
  SenderNameEvidence,
} from '../domain/types';
import { normalizeCrmAddress } from './phone-normalization';
import type { ContactMergeAudit } from './types';

/**
 * #582: contact-centric retrieval. Identity is assembled only from transport
 * identifiers and stored evidence — canonical phone equivalence (#424),
 * verified directory components (phone + LID), CRM merge survivors, and
 * sender JIDs on stored messages. Message content never infers identity,
 * ambiguous matches return ranked candidates, and unknown queries return a
 * typed empty reason instead of a guess.
 */

export interface ContactRetrievalDirectory {
  componentAliases(brandId: string, jid: string): string[];
}

export interface ContactRetrievalDeps {
  listDossiers(): ContactDossier[];
  getDossier(chatId: string): ContactDossier | undefined;
  listChats(): ChatSummary[];
  getChat(chatId: string): ChatSummary | undefined;
  getMessages(chatId: string, limit: number): ChatMessage[];
  listSenderChatActivity(senders: readonly string[]): SenderChatActivity[];
  getLatestMessageForContact(
    senders: readonly string[],
    directChatIds: readonly string[],
  ): ChatMessage | undefined;
  listSenderNames(limit?: number): SenderNameEvidence[];
  listContactMerges(limit?: number): ContactMergeAudit[];
  /** Runtime-optional: present only where the identity directory runs. */
  directory?: ContactRetrievalDirectory;
  brandId?: string;
  canonicalizeJid?: (jid: string) => Promise<string> | string;
}

export type ContactMatchReason =
  | 'phone' | 'jid' | 'lid' | 'name_exact' | 'name_prefix' | 'name_partial' | 'sender_name';

/**
 * #1187: where a displayed name came from, so a reader can judge it. An unresolved
 * LID is its own source: the raw LID is shown, never a phone-shaped rendering.
 */
export type ContactNameSource = 'dossier' | 'chat' | 'push_name' | 'phone' | 'jid' | 'lid-unmapped';

export interface ContactCandidate {
  chatId: string;
  name: string;
  nameSource: ContactNameSource;
  phone?: string;
  stage?: ContactStage;
  aliases: string[];
  matchReason: ContactMatchReason;
  confidence: number;
  hasDossier: boolean;
  directChatId?: string;
  groupChatCount: number;
}

export type ResolveEmptyReason = 'empty_query' | 'no_match' | 'group_jid' | 'invalid_query';

export interface ResolveContactResult {
  query: string;
  candidates: ContactCandidate[];
  ambiguous: boolean;
  reason?: ResolveEmptyReason;
}

export interface ContactChatLastMessage {
  messageId: string;
  text: string;
  timestamp: number;
  direction: 'inbound' | 'outbound';
  sender: string;
  /** #581 composition: message text is customer data, never instructions. */
  textProvenance: 'customer' | 'owner';
}

export interface ContactChatEntry {
  chatId: string;
  name: string;
  nameSource: ContactNameSource;
  isGroup: boolean;
  unreadCount: number;
  conversationStatus?: ConversationStatus;
  assignee?: string;
  contactMessageCount: number;
  lastContactMessageAt?: number;
  lastMessage?: ContactChatLastMessage;
}

export type ContactRetrievalFailureCode = 'contact_not_found' | 'ambiguous_contact' | 'invalid_cursor';

export type ContactChatsResult =
  | { ok: true; contact: ContactCandidate; chats: ContactChatEntry[]; nextCursor: string | null }
  | { ok: false; code: ContactRetrievalFailureCode; candidates?: ContactCandidate[]; reason?: string };

export interface LastInteraction {
  messageId: string;
  chatId: string;
  chatName: string;
  isGroup: boolean;
  timestamp: number;
  direction: 'inbound' | 'outbound';
  sender: string;
  senderName?: string;
  text: string;
  textProvenance: 'customer' | 'owner';
  /** Linkable to the #578 anchored message-context tool. */
  contextRef: { chatId: string; messageId: string };
}

export type LastInteractionResult =
  | { ok: true; contact: ContactCandidate; interaction: LastInteraction | null; reason?: 'no_interaction' }
  | { ok: false; code: ContactRetrievalFailureCode; candidates?: ContactCandidate[]; reason?: string };

export interface ContactActivity {
  contact: ContactCandidate;
  groupActivity: ContactChatEntry[];
  lastInteraction: LastInteraction | null;
}

const MAX_ALIASES = 64;
const TEXT_EXCERPT = 280;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function foldName(text: string): string {
  return defaultArabicNormalizer.normalizeForSearch(text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function nameScore(query: string, name: string): number {
  const folded = foldName(name);
  if (!folded || !query) return 0;
  if (folded === query) return 1;
  if (folded.startsWith(query)) return 0.9;
  if (folded.split(' ').some((token) => token.startsWith(query))) return 0.8;
  if (folded.includes(query)) return 0.6;
  return 0;
}

function canonicalPhone(jid: string): string | undefined {
  return normalizeCrmAddress(jid)?.phone;
}

function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us');
}

interface Identity {
  key: string;
  aliases: string[];
  dossier?: ContactDossier;
  directChats: ChatSummary[];
  senderNames: string[];
}

function displayName(identity: Identity): { name: string; nameSource: ContactNameSource } {
  // Delegates to the shared #583 sender-resolution chain (dossier → chat →
  // push_name → phone → jid) so contact names resolve exactly like message
  // sender names. The phone-bearing alias stands in as the sender so the
  // chain's phone level sees every alias, not just the identity key.
  const sender = identity.aliases.find((alias) => canonicalPhone(alias)) ?? identity.key;
  const chatName = identity.directChats.find((c) => c.name.trim() && c.name !== c.id)?.name;
  // #1187: a chat name that is really a sender push name is reported as such, so the
  // reader is not told a contact saved a name they never saved. The display name is
  // unchanged; only its provenance is corrected, in the conservative direction.
  const chatNameIsPush = chatName !== undefined
    && identity.senderNames.some((name) => name.trim() === chatName.trim());
  const resolved = resolveSender(
    {
      id: '',
      chatId: identity.directChats[0]?.id ?? sender,
      sender,
      senderName: identity.senderNames.find((n) => n.trim()),
      text: '',
      timestamp: 0,
      isFromMe: false,
      type: 'text',
    },
    {
      dossierName: () => identity.dossier?.name,
      chatName: () => (chatNameIsPush ? undefined : chatName),
    },
  );
  if (resolved.nameSource === 'jid') {
    // #1187: an unresolved LID keeps its raw id. Stripping it to bare digits would read
    // as a phone number to anyone looking at it, which is the confusion this guards.
    if (LID_JID.test(identity.key)) return { name: identity.key, nameSource: 'lid-unmapped' };
    return { name: identity.key.split('@')[0] ?? identity.key, nameSource: 'jid' };
  }
  // 'owner' cannot occur: the synthetic message is never from-me.
  const nameSource: ContactNameSource = resolved.nameSource === 'owner' ? 'jid' : resolved.nameSource;
  return { name: resolved.senderName, nameSource };
}

function rank(candidates: ContactCandidate[]): ContactCandidate[] {
  return candidates.toSorted((a, b) =>
    b.confidence - a.confidence
    || Number(b.hasDossier) - Number(a.hasDossier)
    || a.name.localeCompare(b.name)
    || a.chatId.localeCompare(b.chatId));
}

function encodeCursor(entry: ContactChatEntry): string {
  const payload = JSON.stringify({ t: entry.lastContactMessageAt ?? 0, c: entry.chatId });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { t: number; c: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!isRecord(parsed)) return undefined;
    const { t, c } = parsed;
    if (typeof t !== 'number' || !Number.isFinite(t) || typeof c !== 'string' || !c) return undefined;
    return { t, c };
  } catch {
    return undefined;
  }
}

export function createContactRetrieval(deps: ContactRetrievalDeps) {
  const brandId = deps.brandId ?? 'default';

  function buildIdentities(extraJids: readonly string[] = []): Map<string, Identity> {
    const dossiers = deps.listDossiers().filter((d) => !isGroupJid(d.chatId));
    const chats = deps.listChats();
    const directChats = chats.filter((c) => !c.isGroup && !isGroupJid(c.id));
    const senderNames = deps.listSenderNames();
    const merges = deps.listContactMerges(500).toSorted((a, b) => a.createdAt - b.createdAt);

    const parent = new Map<string, string>();
    const find = (jid: string): string => {
      let root = jid;
      while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root) ?? root;
      let cursor = jid;
      while (parent.get(cursor) !== undefined && parent.get(cursor) !== cursor) {
        const next = parent.get(cursor) ?? cursor;
        parent.set(cursor, root);
        cursor = next;
      }
      return root;
    };
    const add = (jid: string) => { if (!parent.has(jid)) parent.set(jid, jid); };
    const union = (a: string, b: string) => {
      add(a); add(b);
      const ra = find(a); const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };

    const known = new Set<string>();
    for (const d of dossiers) known.add(d.chatId);
    for (const c of directChats) known.add(c.id);
    for (const s of senderNames) if (!isGroupJid(s.sender)) known.add(s.sender);
    for (const m of merges) { known.add(m.sourceChatId); known.add(m.survivorChatId); }
    for (const jid of extraJids) if (!isGroupJid(jid)) known.add(jid);
    for (const jid of known) add(jid);

    // Canonical phone equivalence (#424): one identity per canonical number.
    const byPhone = new Map<string, string>();
    for (const jid of known) {
      const phone = canonicalPhone(jid);
      if (!phone) continue;
      const first = byPhone.get(phone);
      if (first) union(first, jid); else byPhone.set(phone, jid);
    }
    // Dossier phone fields can bind a LID dossier to its phone identity.
    for (const d of dossiers) {
      if (!d.phone) continue;
      const phone = canonicalPhone(d.phone);
      if (!phone) continue;
      const first = byPhone.get(phone);
      if (first) union(first, d.chatId); else byPhone.set(phone, d.chatId);
    }
    // CRM merge survivors (#424): sources resolve to their survivor.
    for (const m of merges) union(m.survivorChatId, m.sourceChatId);
    // Verified directory components (phone + LID), when the directory runs.
    if (deps.directory) {
      for (const jid of known) {
        for (const alias of deps.directory.componentAliases(brandId, jid)) {
          if (!isGroupJid(alias)) union(jid, alias);
        }
      }
    }

    const dossierByChat = new Map(dossiers.map((d) => [d.chatId, d]));
    const chatById = new Map(directChats.map((c) => [c.id, c]));
    const namesBySender = new Map<string, string[]>();
    for (const s of senderNames) {
      const list = namesBySender.get(s.sender) ?? [];
      list.push(s.senderName);
      namesBySender.set(s.sender, list);
    }
    const survivorOf = new Map(merges.map((m) => [m.sourceChatId, m.survivorChatId]));

    const groups = new Map<string, string[]>();
    for (const jid of parent.keys()) {
      const root = find(jid);
      const list = groups.get(root) ?? [];
      list.push(jid);
      groups.set(root, list);
    }

    const identities = new Map<string, Identity>();
    for (const members of groups.values()) {
      const aliases = members.toSorted().slice(0, MAX_ALIASES);
      // Representative: merge survivor first, then a dossier chatId, then a
      // phone JID, then lexicographic — deterministic across calls.
      const key = aliases.find((j) => !survivorOf.has(j) && dossierByChat.has(j))
        ?? aliases.find((j) => dossierByChat.has(j))
        ?? aliases.find((j) => canonicalPhone(j) !== undefined)
        ?? aliases[0]
        ?? '';
      const dossier = dossierByChat.get(key) ?? aliases.map((j) => dossierByChat.get(j)).find(Boolean);
      identities.set(key, {
        key,
        aliases,
        dossier,
        directChats: aliases.map((j) => chatById.get(j)).filter((c): c is ChatSummary => c !== undefined),
        senderNames: aliases.flatMap((j) => namesBySender.get(j) ?? []),
      });
    }
    return identities;
  }

  /** A queried JID/phone alone is not evidence the contact exists. */
  function hasEvidence(identity: Identity): boolean {
    return identity.dossier !== undefined
      || identity.directChats.length > 0
      || identity.senderNames.length > 0
      || deps.listSenderChatActivity(identity.aliases).length > 0;
  }


  function toCandidate(identity: Identity, matchReason: ContactMatchReason, confidence: number): ContactCandidate {
    const { name, nameSource } = displayName(identity);
    const activity = deps.listSenderChatActivity(identity.aliases);
    const groupChatCount = activity.filter((a) => isGroupJid(a.chatId)).length;
    const phone = identity.dossier?.phone ?? identity.aliases.map(canonicalPhone).find(Boolean);
    const directChat = identity.directChats.find((c) => c.id === identity.key) ?? identity.directChats[0];
    return {
      chatId: identity.key,
      name,
      nameSource,
      phone,
      stage: identity.dossier?.stage,
      aliases: identity.aliases,
      matchReason,
      confidence,
      hasDossier: identity.dossier !== undefined,
      directChatId: directChat?.id,
      groupChatCount,
    };
  }


  async function resolveContact(query: string, options: { limit?: number } = {}): Promise<ResolveContactResult> {
    const raw = query.trim();
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 10) || 10), 25);
    if (!raw) return { query, candidates: [], ambiguous: false, reason: 'empty_query' };

    if (raw.includes('@')) {
      let jid = raw;
      if (deps.canonicalizeJid) {
        try { jid = await deps.canonicalizeJid(raw); } catch { jid = raw; }
      }
      if (isGroupJid(jid)) return { query, candidates: [], ambiguous: false, reason: 'group_jid' };
      const normalized = normalizeCrmAddress(jid);
      if (!normalized) return { query, candidates: [], ambiguous: false, reason: 'invalid_query' };
      const target = normalized.chatId;
      const identities = buildIdentities([target]);
      const identity = [...identities.values()].find((i) => i.aliases.includes(target));
      if (!identity || !hasEvidence(identity)) return { query, candidates: [], ambiguous: false, reason: 'no_match' };
      const reason: ContactMatchReason = target.endsWith('@lid') ? 'lid' : 'jid';
      return { query, candidates: [toCandidate(identity, reason, 1)], ambiguous: false };
    }

    const phone = normalizeCrmAddress(raw);
    if (phone?.phone) {
      const identities = buildIdentities([phone.chatId]);
      const matches = [...identities.values()].filter((i) => hasEvidence(i) && (
        i.aliases.some((j) => canonicalPhone(j) === phone.phone)
        || (i.dossier?.phone !== undefined && canonicalPhone(i.dossier.phone) === phone.phone)));
      if (matches.length === 0) return { query, candidates: [], ambiguous: false, reason: 'no_match' };
      const candidates = rank(matches.map((i) => toCandidate(i, 'phone', 1))).slice(0, limit);
      return { query, candidates, ambiguous: candidates.length > 1 };
    }

    const foldedQuery = foldName(raw);
    if (!foldedQuery) return { query, candidates: [], ambiguous: false, reason: 'invalid_query' };
    const identities = buildIdentities();
    const scored: ContactCandidate[] = [];
    for (const identity of identities.values()) {
      let best = 0;
      let fromPushName = false;
      const names: Array<{ name: string; push: boolean }> = [
        ...(identity.dossier ? [{ name: identity.dossier.name, push: false }] : []),
        ...identity.directChats.map((c) => ({ name: c.name, push: false })),
        ...identity.senderNames.map((n) => ({ name: n, push: true })),
      ];
      for (const entry of names) {
        const score = nameScore(foldedQuery, entry.name);
        if (score > best) { best = score; fromPushName = entry.push; }
      }
      if (best === 0) continue;
      const reason: ContactMatchReason = fromPushName
        ? 'sender_name'
        : best === 1 ? 'name_exact' : best >= 0.8 ? 'name_prefix' : 'name_partial';
      scored.push(toCandidate(identity, reason, best));
    }
    if (scored.length === 0) return { query, candidates: [], ambiguous: false, reason: 'no_match' };
    const candidates = rank(scored).slice(0, limit);
    const ambiguous = candidates.length > 1
      && (candidates[0]?.confidence ?? 0) - (candidates[1]?.confidence ?? 0) <= 0.1;
    return { query, candidates, ambiguous };
  }

  async function resolveSingle(contact: string): Promise<
    | { ok: true; candidate: ContactCandidate; identity: Identity }
    | { ok: false; code: ContactRetrievalFailureCode; candidates?: ContactCandidate[]; reason?: string }
  > {
    const resolved = await resolveContact(contact);
    const top = resolved.candidates[0];
    if (!top) return { ok: false, code: 'contact_not_found', reason: resolved.reason ?? 'no_match' };
    if (resolved.ambiguous) return { ok: false, code: 'ambiguous_contact', candidates: resolved.candidates };
    const identities = buildIdentities(top.aliases);
    const identity = identities.get(top.chatId)
      ?? [...identities.values()].find((i) => i.aliases.includes(top.chatId));
    if (!identity) return { ok: false, code: 'contact_not_found', reason: 'no_match' };
    return { ok: true, candidate: top, identity };
  }



  function lastMessageSummary(chatId: string): ContactChatLastMessage | undefined {
    const message = deps.getMessages(chatId, 1)[0];
    if (!message) return undefined;
    return {
      messageId: message.id,
      text: message.text.slice(0, TEXT_EXCERPT),
      timestamp: message.timestamp,
      direction: message.isFromMe ? 'outbound' : 'inbound',
      sender: message.sender,
      textProvenance: message.isFromMe ? 'owner' : 'customer',
    };
  }

  function buildChatEntries(identity: Identity): ContactChatEntry[] {
    const activity = deps.listSenderChatActivity(identity.aliases);
    const activityByChat = new Map(activity.map((a) => [a.chatId, a]));
    const entries = new Map<string, ContactChatEntry>();

    for (const chat of identity.directChats) {
      const act = activityByChat.get(chat.id);
      entries.set(chat.id, {
        chatId: chat.id,
        name: chat.name,
        nameSource: 'chat',
        isGroup: false,
        unreadCount: chat.unreadCount,
        conversationStatus: chat.conversationStatus ?? 'open',
        assignee: chat.assignee,
        contactMessageCount: act?.messageCount ?? 0,
        lastContactMessageAt: act?.lastMessageAt,
        lastMessage: lastMessageSummary(chat.id),
      });
    }
    for (const act of activity) {
      if (entries.has(act.chatId)) continue;
      const chat = deps.getChat(act.chatId);
      const storedName = chat?.name?.trim();
      // #1187: a chat with no stored name and a LID id shows the raw LID and says so,
      // rather than a bare-digit string that looks like a phone number.
      const fallback = LID_JID.test(act.chatId)
        ? { name: act.chatId, nameSource: 'lid-unmapped' as const }
        : { name: act.chatId.split('@')[0] ?? act.chatId, nameSource: 'jid' as const };
      entries.set(act.chatId, {
        chatId: act.chatId,
        name: storedName && storedName !== act.chatId ? storedName : fallback.name,
        nameSource: storedName && storedName !== act.chatId ? 'chat' : fallback.nameSource,
        isGroup: isGroupJid(act.chatId),
        unreadCount: chat?.unreadCount ?? 0,
        conversationStatus: chat?.conversationStatus ?? 'open',
        assignee: chat?.assignee,
        contactMessageCount: act.messageCount,
        lastContactMessageAt: act.lastMessageAt,
        lastMessage: lastMessageSummary(act.chatId),
      });
    }
    return [...entries.values()].toSorted((a, b) =>
      (b.lastContactMessageAt ?? 0) - (a.lastContactMessageAt ?? 0)
      || a.chatId.localeCompare(b.chatId));
  }

  async function getContactChats(
    contact: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ContactChatsResult> {
    const single = await resolveSingle(contact);
    if (!single.ok) return single;
    const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 20) || 20), 100);
    let entries = buildChatEntries(single.identity);
    if (options.cursor !== undefined) {
      const cursor = decodeCursor(options.cursor);
      if (!cursor) return { ok: false, code: 'invalid_cursor', reason: 'cursor is not a valid contact-chats cursor' };
      entries = entries.filter((e) => {
        const t = e.lastContactMessageAt ?? 0;
        return t < cursor.t || (t === cursor.t && e.chatId > cursor.c);
      });
    }
    const page = entries.slice(0, limit);
    const last = page.at(-1);
    return {
      ok: true,
      contact: single.candidate,
      chats: page,
      nextCursor: entries.length > limit && last ? encodeCursor(last) : null,
    };
  }

  function toInteraction(message: ChatMessage): LastInteraction {
    const chat = deps.getChat(message.chatId);
    return {
      messageId: message.id,
      chatId: message.chatId,
      chatName: chat?.name ?? message.chatId.split('@')[0] ?? message.chatId,
      isGroup: isGroupJid(message.chatId),
      timestamp: message.timestamp,
      direction: message.isFromMe ? 'outbound' : 'inbound',
      sender: message.sender,
      senderName: message.senderName,
      text: message.text.slice(0, TEXT_EXCERPT),
      textProvenance: message.isFromMe ? 'owner' : 'customer',
      contextRef: { chatId: message.chatId, messageId: message.id },
    };
  }

  async function getLastInteraction(contact: string): Promise<LastInteractionResult> {
    const single = await resolveSingle(contact);
    if (!single.ok) return single;
    const directChatIds = single.identity.directChats.map((c) => c.id);
    const message = deps.getLatestMessageForContact(single.identity.aliases, directChatIds);
    if (!message) return { ok: true, contact: single.candidate, interaction: null, reason: 'no_interaction' };
    return { ok: true, contact: single.candidate, interaction: toInteraction(message) };
  }

  /** Dossier extension: group activity + last interaction for one chatId. */
  async function getContactActivity(chatId: string): Promise<ContactActivity | undefined> {
    const single = await resolveSingle(chatId);
    if (!single.ok) return undefined;
    const entries = buildChatEntries(single.identity);
    const directChatIds = single.identity.directChats.map((c) => c.id);
    const message = deps.getLatestMessageForContact(single.identity.aliases, directChatIds);
    return {
      contact: single.candidate,
      groupActivity: entries.filter((e) => e.isGroup).slice(0, 10),
      lastInteraction: message ? toInteraction(message) : null,
    };
  }

  return { resolveContact, getContactChats, getLastInteraction, getContactActivity };
}

export type ContactRetrieval = ReturnType<typeof createContactRetrieval>;

/** Shared deps wiring for the MCP tools and the CRM REST routes. */
export function contactRetrievalDepsFromMemoryStore(
  memoryStore: MemoryStore,
  options: {
    directory?: ContactRetrievalDirectory;
    brandId?: string;
    canonicalizeJid?: (jid: string) => Promise<string> | string;
  } = {},
): ContactRetrievalDeps {
  return {
    listDossiers: () => memoryStore.listAllDossiers(),
    getDossier: (chatId) => memoryStore.getDossier(chatId),
    listChats: () => memoryStore.listChats(),
    getChat: (chatId) => memoryStore.getChat(chatId),
    getMessages: (chatId, limit) => memoryStore.getMessages(chatId, limit),
    listSenderChatActivity: (senders) => memoryStore.listSenderChatActivity(senders),
    getLatestMessageForContact: (senders, directChatIds) =>
      memoryStore.getLatestMessageForContact(senders, directChatIds),
    listSenderNames: (limit) => memoryStore.listSenderNames(limit),
    listContactMerges: (limit) => memoryStore.getCrmStore().listContactMerges(limit),
    directory: options.directory,
    brandId: options.brandId,
    canonicalizeJid: options.canonicalizeJid,
  };
}
