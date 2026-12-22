/**
 * #502 slice 1: bring WhatsApp labels into the CRM as tags. The direction is deliberate -
 * labels are the source the owner curates on their phone, and a tag the owner created in
 * the CRM is never deleted or renamed by this pass, because a sync that quietly undoes an
 * owner's edit is worse than a drift the owner can see.
 *
 * Policy, stated once so the code cannot drift from it:
 *  - association is a union: a label membership adds a tag, and nothing here removes one;
 *  - a name collision links to the existing tag rather than creating a second one;
 *  - anything this pass cannot do safely is reported as a conflict, not guessed at.
 */
import { isRecord } from '../mcp/records';

/** One label as the transport reports it. */
export interface WhatsAppLabel {
  id: string;
  name: string;
  color?: string;
}

/** One label membership: this chat carries this label. */
export interface LabelMembership {
  labelId: string;
  chatId: string;
}

export interface CrmTagLike {
  id: string;
  name: string;
  color: string;
}

export type LabelSyncConflictCode =
  | 'duplicate_label_name'
  | 'invalid_label'
  | 'unknown_label_membership'
  | 'unknown_contact'
  | 'ambiguous_crm_tag';

export interface LabelSyncConflict {
  code: LabelSyncConflictCode;
  detail: string;
}

export interface LabelSyncPlan {
  /** Labels whose name has no CRM tag yet. */
  createTags: { labelId: string; name: string; color?: string }[];
  /** Chat and tag pairs the CRM does not have yet. */
  associate: { tagName: string; chatId: string; labelId: string }[];
  conflicts: LabelSyncConflict[];
  /** How many memberships were already in the CRM, for an honest "nothing to do" answer. */
  alreadyAssociated: number;
}

export interface LabelSyncInput {
  labels: readonly WhatsAppLabel[];
  memberships: readonly LabelMembership[];
  tags: readonly CrmTagLike[];
  /** The chat's current tag names, for the chats this pass is about. */
  tagsByChat: ReadonlyMap<string, readonly string[]>;
  /**
   * The chats the CRM actually knows. Required, not optional: associating a label with a
   * chat the CRM has never seen would write a tag onto a contact that does not exist, and a
   * sync that invents contacts is worse than one that reports what it could not place.
   */
  knownChats: ReadonlySet<string>;
}

const nameKey = (name: string): string => name.trim().toLowerCase();

export function planLabelSync(input: LabelSyncInput): LabelSyncPlan {
  const plan: LabelSyncPlan = { createTags: [], associate: [], conflicts: [], alreadyAssociated: 0 };
  const seenNames = new Map<string, string>();
  const ambiguousLabels = new Set<string>();
  const ambiguousTags = new Set<string>();
  const labelById = new Map<string, WhatsAppLabel>();

  // A CRM tag name that appears twice cannot be picked between, so it is never a target.
  const tagsByName = new Map<string, CrmTagLike>();
  for (const tag of input.tags) {
    const key = nameKey(tag.name);
    const existing = tagsByName.get(key);
    if (existing) {
      if (!ambiguousTags.has(key)) {
        ambiguousTags.add(key);
        plan.conflicts.push({ code: 'ambiguous_crm_tag', detail: existing.name.trim() });
      }
      continue;
    }
    tagsByName.set(key, tag);
  }

  for (const label of input.labels) {
    const name = label.name?.trim() ?? '';
    if (!label.id || !name) {
      plan.conflicts.push({ code: 'invalid_label', detail: label.id || '(no id)' });
      continue;
    }
    const key = nameKey(name);
    const previous = seenNames.get(key);
    if (previous !== undefined && previous !== label.id) {
      // Two labels with one name cannot be told apart: report it once and associate neither.
      if (!ambiguousLabels.has(key)) {
        ambiguousLabels.add(key);
        plan.conflicts.push({ code: 'duplicate_label_name', detail: name });
      }
      labelById.set(label.id, label);
      continue;
    }
    seenNames.set(key, label.id);
    labelById.set(label.id, label);
    if (ambiguousTags.has(key)) continue;
    if (!tagsByName.has(key)) {
      plan.createTags.push({ labelId: label.id, name, ...(label.color ? { color: label.color } : {}) });
      tagsByName.set(key, { id: '', name, color: label.color ?? '' });
    }
  }

  // A membership repeated in the same report is one membership, not two.
  const seenMemberships = new Set<string>();
  for (const membership of input.memberships) {
    const pair = `${membership.labelId}\u0000${membership.chatId}`;
    if (seenMemberships.has(pair)) continue;
    seenMemberships.add(pair);
    const label = labelById.get(membership.labelId);
    if (!label) {
      plan.conflicts.push({ code: 'unknown_label_membership', detail: membership.labelId });
      continue;
    }
    const key = nameKey(label.name);
    if (ambiguousLabels.has(key) || ambiguousTags.has(key)) continue;
    if (!input.knownChats.has(membership.chatId)) {
      plan.conflicts.push({ code: 'unknown_contact', detail: membership.chatId });
      continue;
    }
    const canonical = tagsByName.get(key)?.name.trim() ?? label.name.trim();
    const current = input.tagsByChat.get(membership.chatId) ?? [];
    if (current.some((name) => nameKey(name) === key)) {
      plan.alreadyAssociated += 1;
      continue;
    }
    plan.associate.push({ tagName: canonical, chatId: membership.chatId, labelId: label.id });
  }
  return plan;
}

export interface LabelSyncStore {
  findOrCreateTag(name: string, color?: string): CrmTagLike;
  addTagToContact(chatId: string, tagName: string, color?: string): CrmTagLike;
}

export interface LabelSyncResult {
  tagsCreated: number;
  associationsAdded: number;
  conflicts: LabelSyncConflict[];
  /** #504: chats whose tag set changed (or would change on a dry run). */
  associatedChatIds: string[];
}

/**
 * Applies a plan. Nothing is removed and nothing is renamed, so running this twice is the
 * same as running it once. A dry run returns what would have happened without writing.
 */
export function applyLabelSync(
  store: LabelSyncStore,
  plan: LabelSyncPlan,
  options: { dryRun?: boolean } = {}
): LabelSyncResult {
  const associatedChatIds = [...new Set(plan.associate.map((a) => a.chatId))];
  if (options.dryRun) {
    return {
      tagsCreated: plan.createTags.length,
      associationsAdded: plan.associate.length,
      conflicts: plan.conflicts,
      associatedChatIds,
    };
  }
  let tagsCreated = 0;
  for (const tag of plan.createTags) {
    store.findOrCreateTag(tag.name, tag.color);
    tagsCreated += 1;
  }
  let associationsAdded = 0;
  for (const association of plan.associate) {
    store.addTagToContact(association.chatId, association.tagName);
    associationsAdded += 1;
  }
  return { tagsCreated, associationsAdded, conflicts: plan.conflicts, associatedChatIds };
}

/** Reads the transport's label payload without trusting its shape. */
export function parseWhatsAppLabels(payload: unknown): WhatsAppLabel[] {
  if (!Array.isArray(payload)) return [];
  const labels: WhatsAppLabel[] = [];
  for (const entry of payload) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    if (!id || !name.trim()) continue;
    labels.push({ id, name: name.trim(), ...(typeof entry.color === 'string' ? { color: entry.color } : {}) });
  }
  return labels;
}
