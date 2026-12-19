/**
 * #502: the CRM → WhatsApp label direction. Slice 1 brought labels into the
 * CRM as tags; this module carries CRM tags back onto the phone so the two
 * views stop drifting.
 *
 * Policy, stated once so the code cannot drift from it:
 *  - CRM wins on rename: a linked label follows its tag's name. When both
 *    sides renamed since the link snapshot, the tag name still wins and the
 *    divergence is reported as a conflict, never silently merged.
 *  - Only the phone renamed: push does nothing — the pull direction adopts
 *    the phone's rename into the tag, and two-way reconcile runs pull first.
 *  - Association is a union: push adds memberships the phone lacks and
 *    never removes one. Explicit removals propagate through the sync
 *    service's mutation handling, not through this bulk pass, because a
 *    bulk pass cannot tell "removed on the other side" from "not synced yet".
 *  - A label this pass creates is keyed by the CRM tag id, so creating it
 *    twice is the same app-state patch, not a duplicate label.
 *  - Anything ambiguous (two labels with one name, an unknown chat) is
 *    reported as a conflict, not guessed at.
 */
import type { LabelLink } from './crm-store';
import { labelColorId } from '../transport/label-events';
import type { CrmTagLike, LabelMembership, WhatsAppLabel } from './label-sync';

export interface LabelWriter {
  upsertLabel(label: { id: string; name: string; colorId?: number; deleted?: boolean }): Promise<void>;
  addChatLabel(chatId: string, labelId: string): Promise<void>;
  removeChatLabel(chatId: string, labelId: string): Promise<void>;
}

export type LabelPushConflictCode =
  | 'duplicate_label_name'
  | 'ambiguous_crm_tag'
  | 'rename_conflict_crm_wins'
  | 'unknown_contact';

export interface LabelPushConflict {
  code: LabelPushConflictCode;
  detail: string;
}

export interface LabelPushPlan {
  createLabels: { labelId: string; tagId: string; name: string; colorId?: number }[];
  renameLabels: { labelId: string; tagId: string; from: string; to: string }[];
  associate: { chatId: string; labelId: string; tagId: string }[];
  /** Links to persist once the writes above land (snapshots at post-push names). */
  linkUpserts: { labelId: string; tagId: string; labelName: string; tagName: string }[];
  conflicts: LabelPushConflict[];
  alreadyAssociated: number;
}

export interface LabelPushInput {
  tags: readonly CrmTagLike[];
  /** Chat → current CRM tag names. */
  tagsByChat: ReadonlyMap<string, readonly string[]>;
  labels: readonly WhatsAppLabel[];
  memberships: readonly LabelMembership[];
  links: readonly LabelLink[];
  knownChats: ReadonlySet<string>;
}

const nameKey = (name: string): string => name.trim().toLowerCase();

export function planLabelPush(input: LabelPushInput): LabelPushPlan {
  const plan: LabelPushPlan = {
    createLabels: [],
    renameLabels: [],
    associate: [],
    linkUpserts: [],
    conflicts: [],
    alreadyAssociated: 0,
  };

  // Two labels with one name cannot be told apart: neither is a write target.
  const labelsByName = new Map<string, WhatsAppLabel>();
  const ambiguousLabelNames = new Set<string>();
  const labelById = new Map<string, WhatsAppLabel>();
  for (const label of input.labels) {
    labelById.set(label.id, label);
    const key = nameKey(label.name);
    const existing = labelsByName.get(key);
    if (existing && existing.id !== label.id) {
      if (!ambiguousLabelNames.has(key)) {
        ambiguousLabelNames.add(key);
        plan.conflicts.push({ code: 'duplicate_label_name', detail: label.name.trim() });
      }
      continue;
    }
    labelsByName.set(key, label);
  }

  // A CRM tag name that appears twice cannot be picked between.
  const tagsByName = new Map<string, CrmTagLike>();
  const ambiguousTagNames = new Set<string>();
  for (const tag of input.tags) {
    const key = nameKey(tag.name);
    const existing = tagsByName.get(key);
    if (existing && existing.id !== tag.id) {
      if (!ambiguousTagNames.has(key)) {
        ambiguousTagNames.add(key);
        plan.conflicts.push({ code: 'ambiguous_crm_tag', detail: existing.name.trim() });
      }
      continue;
    }
    tagsByName.set(key, tag);
  }

  const linkByTag = new Map(input.links.map((link) => [link.tagId, link]));
  const linkByLabel = new Map(input.links.map((link) => [link.labelId, link]));
  const membershipSet = new Set(input.memberships.map((m) => `${m.labelId}\u0000${m.chatId}`));

  // Resolve each tag to its label: durable link first, then label id equal
  // to the tag id (a label this sync created), then a name match.
  const labelIdByTagId = new Map<string, string>();
  for (const tag of input.tags) {
    const key = nameKey(tag.name);
    if (ambiguousTagNames.has(key)) continue;
    const link = linkByTag.get(tag.id);
    const linkedLabel = link ? labelById.get(link.labelId) : undefined;
    const idLabel = labelById.get(tag.id);
    const nameLabel = ambiguousLabelNames.has(key) ? undefined : labelsByName.get(key);
    // A name-matched label already linked to a different tag is not ours to claim.
    const claimableNameLabel = nameLabel && !linkByLabel.has(nameLabel.id) ? nameLabel : undefined;
    const label = linkedLabel ?? idLabel ?? claimableNameLabel;

    if (!label) {
      if (ambiguousLabelNames.has(key)) continue; // reported above; never create a third
      const colorId = labelColorId(tag.color);
      plan.createLabels.push({
        labelId: tag.id,
        tagId: tag.id,
        name: tag.name.trim(),
        ...(colorId !== undefined ? { colorId } : {}),
      });
      labelIdByTagId.set(tag.id, tag.id);
      plan.linkUpserts.push({ labelId: tag.id, tagId: tag.id, labelName: tag.name.trim(), tagName: tag.name.trim() });
      continue;
    }

    labelIdByTagId.set(tag.id, label.id);
    // Case/whitespace-only differences are the same name (the pull planner
    // links on the same key); only a real name divergence is a rename.
    if (nameKey(label.name) !== nameKey(tag.name)) {
      const phoneRenamed = link !== undefined && label.name.trim() !== link.labelName.trim();
      const crmRenamed = link === undefined || tag.name.trim() !== link.tagName.trim();
      if (crmRenamed) {
        plan.renameLabels.push({ labelId: label.id, tagId: tag.id, from: label.name.trim(), to: tag.name.trim() });
        if (phoneRenamed && link) {
          plan.conflicts.push({ code: 'rename_conflict_crm_wins', detail: link.tagName.trim() });
        }
        plan.linkUpserts.push({ labelId: label.id, tagId: tag.id, labelName: tag.name.trim(), tagName: tag.name.trim() });
      }
      // Phone-only rename: pull adopts it; push leaves the label alone and
      // keeps the old snapshot so pull can still see the divergence.
      continue;
    }
    plan.linkUpserts.push({ labelId: label.id, tagId: tag.id, labelName: label.name.trim(), tagName: tag.name.trim() });
  }

  const seenAssociations = new Set<string>();
  for (const [chatId, tagNames] of input.tagsByChat) {
    for (const tagName of tagNames) {
      const key = nameKey(tagName);
      if (ambiguousTagNames.has(key) || ambiguousLabelNames.has(key)) continue;
      const tag = tagsByName.get(key);
      if (!tag) continue;
      const labelId = labelIdByTagId.get(tag.id);
      if (!labelId) continue;
      const pair = `${labelId}\u0000${chatId}`;
      if (seenAssociations.has(pair)) continue;
      seenAssociations.add(pair);
      if (!input.knownChats.has(chatId)) {
        plan.conflicts.push({ code: 'unknown_contact', detail: chatId });
        continue;
      }
      if (membershipSet.has(pair)) {
        plan.alreadyAssociated += 1;
        continue;
      }
      plan.associate.push({ chatId, labelId, tagId: tag.id });
    }
  }
  return plan;
}

export interface LabelPushFailure {
  op: 'create_label' | 'rename_label' | 'associate';
  labelId: string;
  chatId?: string;
  error: string;
}

export interface LabelPushResult {
  labelsCreated: number;
  labelsRenamed: number;
  associationsAdded: number;
  alreadyAssociated: number;
  conflicts: LabelPushConflict[];
  failures: LabelPushFailure[];
  /** Links whose writes landed; the caller persists exactly these. */
  appliedLinks: LabelPushPlan['linkUpserts'];
}

/**
 * Applies a push plan. One failed write never aborts the rest: the failure
 * is reported, associations for a label that failed to be created/renamed
 * are skipped (they would target a label that may not exist), and links are
 * only reported applied for writes that actually landed. A dry run reports
 * what would have happened without writing.
 */
export async function applyLabelPush(
  writer: LabelWriter,
  plan: LabelPushPlan,
  options: { dryRun?: boolean } = {},
): Promise<LabelPushResult> {
  if (options.dryRun) {
    return {
      labelsCreated: plan.createLabels.length,
      labelsRenamed: plan.renameLabels.length,
      associationsAdded: plan.associate.length,
      alreadyAssociated: plan.alreadyAssociated,
      conflicts: plan.conflicts,
      failures: [],
      appliedLinks: plan.linkUpserts,
    };
  }
  const failures: LabelPushFailure[] = [];
  const failedLabels = new Set<string>();
  let labelsCreated = 0;
  for (const entry of plan.createLabels) {
    try {
      await writer.upsertLabel({
        id: entry.labelId,
        name: entry.name,
        ...(entry.colorId !== undefined ? { colorId: entry.colorId } : {}),
      });
      labelsCreated += 1;
    } catch (error) {
      failedLabels.add(entry.labelId);
      failures.push({
        op: 'create_label',
        labelId: entry.labelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  let labelsRenamed = 0;
  for (const entry of plan.renameLabels) {
    try {
      await writer.upsertLabel({ id: entry.labelId, name: entry.to });
      labelsRenamed += 1;
    } catch (error) {
      failedLabels.add(entry.labelId);
      failures.push({
        op: 'rename_label',
        labelId: entry.labelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  let associationsAdded = 0;
  for (const entry of plan.associate) {
    if (failedLabels.has(entry.labelId)) continue;
    try {
      await writer.addChatLabel(entry.chatId, entry.labelId);
      associationsAdded += 1;
    } catch (error) {
      failures.push({
        op: 'associate',
        labelId: entry.labelId,
        chatId: entry.chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    labelsCreated,
    labelsRenamed,
    associationsAdded,
    alreadyAssociated: plan.alreadyAssociated,
    conflicts: plan.conflicts,
    failures,
    appliedLinks: plan.linkUpserts.filter((link) => !failedLabels.has(link.labelId)),
  };
}
