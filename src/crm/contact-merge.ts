/**
 * Contact dedupe merge tooling (#414): possible-duplicate discovery, dry-run
 * merge plans, and explicit operator-applied merges.
 *
 * Safety policy:
 * - Nothing merges silently. `applyContactMerge` is an explicit operator
 *   action; the API additionally requires `confirm: true`.
 * - Exact groups (every member is a phone JID canonicalizing to the same
 *   digits) may merge after preview. Ambiguous groups (a member linked only
 *   by its dossier phone field, e.g. a `@lid` contact) need a separate
 *   `acknowledgeAmbiguous` — phone/LID equivalence is never inferred.
 * - Consent is restrictive: a broadcast opt-out on either side survives the
 *   merge, and the least-automated chat mode wins (enforced in the store).
 * - Every applied merge writes an audit row with the source dossier
 *   snapshot, field decisions and move counts; re-applying with the same
 *   idempotency key (or after the source is gone) returns the audit row
 *   instead of merging twice.
 */

import type { MemoryStore } from '../domain/memory-store';
import type { ContactDossier, ContactStage } from '../domain/types';
import type { ChatRecordCounts } from '../domain/db';
import type { CrmStore } from './crm-store';
import type { ContactMergeAudit } from './types';
import { canonicalizePhoneDigits, type PhoneNormalizeOptions } from './phone';
import type {
  AttributionCarryPreview, AttributionCarryResult, AttributionStore,
} from '../attribution/store';

/**
 * #463: attribution lives in its own store, so a merge carries it through an
 * explicit dependency. Absent means the runtime captures no attribution and
 * the merge behaves exactly as it did before the carry existed.
 */
export interface ContactMergeDeps {
  attribution?: { brandId: string; store: AttributionStore };
}

export type DuplicateClassification = 'exact' | 'ambiguous';

export interface DuplicateMember {
  chatId: string;
  /** Canonical digits from the chat id itself; absent for non-phone JIDs. */
  chatIdDigits?: string;
  /** Canonical digits from the dossier phone field, when present. */
  phoneDigits?: string;
  hasDossier: boolean;
  hasChat: boolean;
  name?: string;
  stage?: ContactStage;
  updatedAt?: number;
  messages: number;
}

export interface DuplicateGroup {
  canonicalDigits: string;
  canonicalChatId: string;
  classification: DuplicateClassification;
  members: DuplicateMember[];
  suggestedSurvivorChatId: string;
}

export interface ContactMergePlan {
  sourceChatId: string;
  survivorChatId: string;
  canonicalDigits: string;
  classification: DuplicateClassification;
  mergedDossier: ContactDossier;
  fieldDecisions: string[];
  tags: { source: string[]; survivor: string[]; union: string[] };
  consent: { sourceOptedOut: boolean; survivorOptedOut: boolean; resultOptedOut: boolean };
  counts: { source: ChatRecordCounts; survivor: ChatRecordCounts };
  warnings: string[];
  /** #463: what the merge does to ad attribution, when the runtime captures it. */
  attribution?: AttributionCarryPreview;
}

export interface ContactMergeResult {
  alreadyMerged: boolean;
  survivorChatId: string;
  sourceChatId: string;
  audit: ContactMergeAudit;
  dossier?: ContactDossier;
  tags: string[];
  /** #463: the attribution carry outcome, when the runtime captures it. */
  attribution?: AttributionCarryResult;
}

export class ContactMergeError extends Error {
  readonly code: 'not_found' | 'same_contact' | 'different_identity' | 'ambiguous' | 'group_chat';
  constructor(code: ContactMergeError['code'], message: string) {
    super(message);
    this.name = 'ContactMergeError';
    this.code = code;
  }
}

const STAGE_RANK: Record<ContactStage, number> = {
  lead: 0, qualified: 1, negotiation: 2, customer: 3, vip: 4, archived: -1,
};

function isPlaceholderName(name: string | undefined, chatId: string): boolean {
  if (!name || !name.trim()) return true;
  const trimmed = name.trim();
  if (/^\+?\d+$/.test(trimmed)) return true;
  return trimmed === (chatId.split('@')[0] ?? chatId);
}

function unionStrings(survivor: readonly string[], source: readonly string[]): string[] {
  const seen = new Set(survivor.map((s) => s.trim().toLowerCase()));
  const out = [...survivor];
  for (const item of source) {
    const key = item.trim().toLowerCase();
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Field-level dossier merge. Survivor wins ties; a real name beats a
 * placeholder; stage takes the furthest progress (archived only when both
 * are archived); facts/commitments union; notes concatenate so neither
 * side's words are lost.
 */
export function mergeDossierFields(
  survivor: ContactDossier,
  source: ContactDossier,
  canonicalDigits: string | null,
  now = Date.now(),
): { merged: ContactDossier; decisions: string[] } {
  const decisions: string[] = [];

  let name = survivor.name;
  if (isPlaceholderName(survivor.name, survivor.chatId) && !isPlaceholderName(source.name, source.chatId)) {
    name = source.name;
    decisions.push('name: source (survivor name was a placeholder)');
  } else {
    decisions.push('name: survivor');
  }

  let stage: ContactStage;
  if (survivor.stage === 'archived' && source.stage === 'archived') {
    stage = 'archived';
    decisions.push('stage: archived (both archived)');
  } else if (STAGE_RANK[source.stage] > STAGE_RANK[survivor.stage]) {
    stage = source.stage;
    decisions.push(`stage: source (${source.stage} is further along than ${survivor.stage})`);
  } else {
    stage = survivor.stage === 'archived' ? source.stage : survivor.stage;
    decisions.push(`stage: ${stage === source.stage ? 'source (survivor was archived)' : 'survivor'}`);
  }

  const facts = unionStrings(survivor.facts, source.facts);
  decisions.push(`facts: union (${facts.length} kept)`);
  const commitments = unionStrings(survivor.commitments, source.commitments);
  decisions.push(`commitments: union (${commitments.length} kept)`);

  let notes: string | undefined;
  if (survivor.notes && source.notes && survivor.notes.trim() !== source.notes.trim()) {
    notes = `${survivor.notes}\n--- merged from ${source.chatId} ---\n${source.notes}`;
    decisions.push('notes: concatenated (both kept)');
  } else {
    notes = survivor.notes ?? source.notes;
    decisions.push('notes: single source');
  }

  const preferredTone = survivor.preferredTone ?? source.preferredTone;
  decisions.push(`preferredTone: ${survivor.preferredTone ? 'survivor' : source.preferredTone ? 'source' : 'none'}`);

  const phone = canonicalDigits ? `+${canonicalDigits}` : survivor.phone ?? source.phone;
  decisions.push(`phone: ${canonicalDigits ? 'canonical' : 'survivor/source'}`);

  return {
    merged: {
      chatId: survivor.chatId,
      name,
      phone,
      stage,
      facts,
      commitments,
      preferredTone,
      notes,
      updatedAt: now,
    },
    decisions,
  };
}

function memberOf(
  memoryStore: MemoryStore,
  chatId: string,
  dossier: ContactDossier | undefined,
  options?: PhoneNormalizeOptions,
): DuplicateMember {
  const counts = memoryStore.countChatRecords(chatId);
  return {
    chatId,
    chatIdDigits: canonicalizePhoneDigits(chatId, options) ?? undefined,
    phoneDigits: dossier?.phone ? canonicalizePhoneDigits(dossier.phone, options) ?? undefined : undefined,
    hasDossier: Boolean(dossier),
    hasChat: counts.chatExists,
    name: dossier?.name,
    stage: dossier?.stage,
    updatedAt: dossier?.updatedAt,
    messages: counts.messages,
  };
}

function suggestSurvivor(members: readonly DuplicateMember[], canonicalChatId: string): string {
  const sorted = [...members].toSorted((a, b) => {
    const aCanon = a.chatId === canonicalChatId ? 0 : 1;
    const bCanon = b.chatId === canonicalChatId ? 0 : 1;
    if (aCanon !== bCanon) return aCanon - bCanon;
    if (a.messages !== b.messages) return b.messages - a.messages;
    if ((a.updatedAt ?? 0) !== (b.updatedAt ?? 0)) return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    return a.chatId.localeCompare(b.chatId);
  });
  return sorted[0]?.chatId ?? canonicalChatId;
}

/**
 * Groups of chat ids that may be the same person: same canonical digits via
 * the chat id (exact) or via a dossier phone field (ambiguous when a member
 * is not itself a phone JID for those digits).
 */
export function findDuplicateGroups(
  memoryStore: MemoryStore,
  options?: PhoneNormalizeOptions,
): DuplicateGroup[] {
  const dossiers = memoryStore.listAllDossiers();
  const dossierByChatId = new Map(dossiers.map((d) => [d.chatId, d]));
  const chatIds = new Set<string>(dossierByChatId.keys());
  for (const chat of memoryStore.listChats()) {
    if (!chat.isGroup && !chat.id.endsWith('@g.us')) chatIds.add(chat.id);
  }

  const byDigits = new Map<string, DuplicateMember[]>();
  for (const chatId of chatIds) {
    const member = memberOf(memoryStore, chatId, dossierByChatId.get(chatId), options);
    const key = member.chatIdDigits ?? member.phoneDigits;
    if (!key) continue;
    const group = byDigits.get(key) ?? [];
    group.push(member);
    byDigits.set(key, group);
  }

  const groups: DuplicateGroup[] = [];
  for (const [canonicalDigits, members] of byDigits) {
    if (members.length < 2) continue;
    const canonicalChatId = `${canonicalDigits}@s.whatsapp.net`;
    const classification: DuplicateClassification = members.every((m) => m.chatIdDigits === canonicalDigits)
      ? 'exact'
      : 'ambiguous';
    groups.push({
      canonicalDigits,
      canonicalChatId,
      classification,
      members: [...members].toSorted((a, b) => a.chatId.localeCompare(b.chatId)),
      suggestedSurvivorChatId: suggestSurvivor(members, canonicalChatId),
    });
  }
  return groups.toSorted((a, b) => a.canonicalDigits.localeCompare(b.canonicalDigits));
}

function assertMergeableChatId(chatId: string): void {
  if (chatId.endsWith('@g.us') || chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter')) {
    throw new ContactMergeError('group_chat', `Group/broadcast chat ${chatId} cannot be merged as a contact`);
  }
}

function loadSide(
  memoryStore: MemoryStore,
  chatId: string,
  options?: PhoneNormalizeOptions,
): { member: DuplicateMember; dossier: ContactDossier } {
  const dossier = memoryStore.getDossier(chatId);
  const member = memberOf(memoryStore, chatId, dossier, options);
  if (!member.hasDossier && !member.hasChat) {
    throw new ContactMergeError('not_found', `No contact or chat found for ${chatId}`);
  }
  const chat = memoryStore.getChat(chatId);
  const effectiveDossier: ContactDossier = dossier ?? {
    chatId,
    name: chat?.name ?? chatId.split('@')[0] ?? chatId,
    phone: chat?.phoneNumber ? `+${chat.phoneNumber.replace(/\D/g, '')}` : undefined,
    stage: 'lead',
    facts: [],
    commitments: [],
    updatedAt: chat?.lastTimestamp ?? 0,
  };
  return { member, dossier: effectiveDossier };
}

/** Dry-run merge plan: field decisions, tag union, consent outcome and record counts. Writes nothing. */
export function planContactMerge(
  memoryStore: MemoryStore,
  crmStore: CrmStore,
  input: { sourceChatId: string; survivorChatId?: string },
  options?: PhoneNormalizeOptions,
  deps: ContactMergeDeps = {},
): ContactMergePlan {
  const sourceChatId = input.sourceChatId.trim();
  assertMergeableChatId(sourceChatId);
  const source = loadSide(memoryStore, sourceChatId, options);

  let survivorChatId = input.survivorChatId?.trim();
  if (!survivorChatId) {
    const digits = source.member.chatIdDigits ?? source.member.phoneDigits;
    const group = digits
      ? findDuplicateGroups(memoryStore, options).find((g) => g.canonicalDigits === digits)
      : undefined;
    survivorChatId = group?.suggestedSurvivorChatId;
    if (!survivorChatId || survivorChatId === sourceChatId) {
      throw new ContactMergeError('different_identity', `No duplicate survivor found for ${sourceChatId}; name one explicitly`);
    }
  }
  assertMergeableChatId(survivorChatId);
  if (survivorChatId === sourceChatId) {
    throw new ContactMergeError('same_contact', 'Source and survivor are the same contact');
  }
  const survivor = loadSide(memoryStore, survivorChatId, options);

  const sourceDigits = source.member.chatIdDigits ?? source.member.phoneDigits;
  const survivorDigits = survivor.member.chatIdDigits ?? survivor.member.phoneDigits;
  if (!sourceDigits || !survivorDigits || sourceDigits !== survivorDigits) {
    throw new ContactMergeError(
      'different_identity',
      `${sourceChatId} and ${survivorChatId} do not share a canonical phone identity`,
    );
  }
  const canonicalDigits = sourceDigits;
  const classification: DuplicateClassification =
    source.member.chatIdDigits === canonicalDigits && survivor.member.chatIdDigits === canonicalDigits
      ? 'exact'
      : 'ambiguous';

  const { merged, decisions } = mergeDossierFields(survivor.dossier, source.dossier, canonicalDigits);
  const sourceTags = crmStore.getContactTags(sourceChatId).map((t) => t.name);
  const survivorTags = crmStore.getContactTags(survivorChatId).map((t) => t.name);
  const union = unionStrings(survivorTags, sourceTags);

  const sourceCounts = memoryStore.countChatRecords(sourceChatId);
  const survivorCounts = memoryStore.countChatRecords(survivorChatId);
  // #463: the preview reports the attribution decision before anything moves:
  // first-touch wins across the pair, so the earlier click origin survives.
  const attribution = deps.attribution
    ? deps.attribution.store.previewAttributionCarry(deps.attribution.brandId, sourceChatId, survivorChatId)
    : undefined;
  if (attribution && (attribution.sourceTouches > 0 || attribution.survivorTouches > 0)) {
    decisions.push(
      `attribution: ${attribution.originWinner === 'none' ? 'no click origin on either side'
        : `${attribution.originWinner} origin wins (earlier click)`}; ` +
      `${attribution.sourceTouches} source touch(es) and ${attribution.pendingConversions} pending conversion(s) carry to the survivor`
    );
  }

  const warnings: string[] = [];
  if (classification === 'ambiguous') {
    warnings.push('Ambiguous identity link (phone field / non-phone JID): explicit acknowledgement required to apply');
  }
  if (sourceCounts.optedOut || survivorCounts.optedOut) {
    warnings.push('An opt-out exists on one side; the merged contact stays opted out');
  }
  if (survivorChatId !== `${canonicalDigits}@s.whatsapp.net`) {
    warnings.push('Survivor is not the canonical chat id; new inbound messages will land on the canonical id');
  }

  return {
    sourceChatId,
    survivorChatId,
    canonicalDigits,
    classification,
    mergedDossier: merged,
    fieldDecisions: decisions,
    tags: { source: sourceTags, survivor: survivorTags, union },
    consent: {
      sourceOptedOut: sourceCounts.optedOut,
      survivorOptedOut: survivorCounts.optedOut,
      resultOptedOut: sourceCounts.optedOut || survivorCounts.optedOut,
    },
    counts: { source: sourceCounts, survivor: survivorCounts },
    warnings,
    ...(attribution ? { attribution } : {}),
  };
}

/**
 * Apply a merge. Idempotent: a repeat call with the same idempotency key, or
 * for a pair already merged, returns the existing audit row untouched.
 */
export function applyContactMerge(
  memoryStore: MemoryStore,
  crmStore: CrmStore,
  input: {
    sourceChatId: string;
    survivorChatId?: string;
    acknowledgeAmbiguous?: boolean;
    idempotencyKey?: string;
    actor?: string;
  },
  options?: PhoneNormalizeOptions,
  deps: ContactMergeDeps = {},
): ContactMergeResult {
  const actor = input.actor?.trim() || 'operator';
  if (input.idempotencyKey) {
    const existing = crmStore.findContactMergeByKey(input.idempotencyKey);
    if (existing) {
      return {
        alreadyMerged: true,
        survivorChatId: existing.survivorChatId,
        sourceChatId: existing.sourceChatId,
        audit: existing,
        dossier: memoryStore.getDossier(existing.survivorChatId),
        tags: crmStore.getContactTags(existing.survivorChatId).map((t) => t.name),
      };
    }
  }

  const sourceChatId = input.sourceChatId.trim();
  const survivorChatId = input.survivorChatId?.trim();
  if (survivorChatId) {
    const prior = crmStore.findContactMerge(sourceChatId, survivorChatId);
    const sourceGone = !memoryStore.getDossier(sourceChatId) && !memoryStore.getChat(sourceChatId);
    if (prior && sourceGone) {
      return {
        alreadyMerged: true,
        survivorChatId,
        sourceChatId,
        audit: prior,
        dossier: memoryStore.getDossier(survivorChatId),
        tags: crmStore.getContactTags(survivorChatId).map((t) => t.name),
      };
    }
  }

  const plan = planContactMerge(memoryStore, crmStore, { sourceChatId, survivorChatId }, options, deps);
  if (plan.classification === 'ambiguous' && !input.acknowledgeAmbiguous) {
    throw new ContactMergeError(
      'ambiguous',
      'Ambiguous identity link: pass acknowledgeAmbiguous to merge a contact linked only by phone field / non-phone JID',
    );
  }

  const sourceDossier = memoryStore.getDossier(plan.sourceChatId);
  const moved = memoryStore.mergeContact(plan.sourceChatId, plan.survivorChatId, plan.mergedDossier);
  if (!moved) {
    throw new ContactMergeError('not_found', `No contact or chat found for ${plan.sourceChatId}`);
  }
  // #463: attribution carries in its own store transaction, after the
  // contact records moved and before the audit row is written, so the audit
  // counts include the carry. The carry is idempotent per pair state: a
  // repeat merge returns the audit row above and never re-carries.
  const attribution = deps.attribution
    ? deps.attribution.store.carryAttributionOnMerge(
      deps.attribution.brandId, plan.sourceChatId, plan.survivorChatId
    )
    : undefined;
  // Tag rows already moved with the chat records; re-assert the union so a
  // tag that only existed as a CRM row on the source cannot be lost.
  for (const tag of plan.tags.union) crmStore.addTagToContact(plan.survivorChatId, tag);

  const audit = crmStore.recordContactMerge({
    survivorChatId: plan.survivorChatId,
    sourceChatId: plan.sourceChatId,
    canonicalDigits: plan.canonicalDigits,
    actor,
    idempotencyKey: input.idempotencyKey,
    fieldDecisions: plan.fieldDecisions,
    counts: {
      ...moved,
      ...(attribution ? {
        attributionTouchesMoved: attribution.touchesMoved,
        attributionConversionsMoved: attribution.conversionsMoved,
      } : {}),
    },
    sourceSnapshot: {
      dossier: sourceDossier ? { ...sourceDossier } : null,
      tags: plan.tags.source,
      counts: { ...plan.counts.source },
      classification: plan.classification,
    },
  });

  return {
    alreadyMerged: false,
    survivorChatId: plan.survivorChatId,
    sourceChatId: plan.sourceChatId,
    audit,
    dossier: memoryStore.getDossier(plan.survivorChatId),
    tags: crmStore.getContactTags(plan.survivorChatId).map((t) => t.name),
    ...(attribution ? { attribution } : {}),
  };
}
