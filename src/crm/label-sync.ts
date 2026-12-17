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

export type LabelSyncConflictCode = 'duplicate_label_name' | 'invalid_label' | 'unknown_label_membership';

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
}

const nameKey = (name: string): string => name.trim().toLowerCase();

export function planLabelSync(input: LabelSyncInput): LabelSyncPlan {
  const plan: LabelSyncPlan = { createTags: [], associate: [], conflicts: [], alreadyAssociated: 0 };
  const tagsByName = new Map(input.tags.map((tag) => [nameKey(tag.name), tag] as const));
  const labelById = new Map<string, WhatsAppLabel>();
  const seenNames = new Map<string, string>();

  for (const label of input.labels) {
    const name = label.name?.trim() ?? '';
    if (!label.id || !name) {
      plan.conflicts.push({ code: 'invalid_label', detail: label.id || '(no id)' });
      continue;
    }
    const key = nameKey(name);
    const previous = seenNames.get(key);
    const duplicate = previous !== undefined && previous !== label.id;
    if (duplicate) {
      // Two labels with one name cannot both own the tag: the first wins and the second is
      // reported, but its memberships still feed the one tag rather than becoming orphans.
      plan.conflicts.push({ code: 'duplicate_label_name', detail: name });
    } else {
      seenNames.set(key, label.id);
    }
    labelById.set(label.id, label);
    if (!duplicate && !tagsByName.has(key)) {
      plan.createTags.push({ labelId: label.id, name, ...(label.color ? { color: label.color } : {}) });
      // The tag does not exist yet, but its name is now taken for the association pass.
      tagsByName.set(key, { id: '', name, color: label.color ?? '' });
    }
  }

  for (const membership of input.memberships) {
    const label = labelById.get(membership.labelId);
    if (!label) {
      plan.conflicts.push({ code: 'unknown_label_membership', detail: membership.labelId });
      continue;
    }
    const canonical = tagsByName.get(nameKey(label.name))?.name ?? label.name.trim();
    const current = input.tagsByChat.get(membership.chatId) ?? [];
    if (current.some((name) => nameKey(name) === nameKey(canonical))) {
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
  if (options.dryRun) {
    return {
      tagsCreated: plan.createTags.length,
      associationsAdded: plan.associate.length,
      conflicts: plan.conflicts,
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
  return { tagsCreated, associationsAdded, conflicts: plan.conflicts };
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
