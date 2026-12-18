/**
 * #502: the reconciliation pass as a runner, so the planner has one caller that reads both
 * sides, decides nothing itself, and reports what it could not place. The labels come from
 * a source port rather than from this module: reading them means talking to the transport,
 * and that reader is a separate concern with its own tests. With no source wired the pass
 * refuses rather than reporting a clean reconciliation it never performed.
 */
import type { CrmStore } from './crm-store';
import {
  applyLabelSync,
  planLabelSync,
  type LabelMembership,
  type LabelSyncResult,
  type WhatsAppLabel,
} from './label-sync';

export interface LabelSource {
  readLabels(): Promise<readonly WhatsAppLabel[]>;
  readMemberships(): Promise<readonly LabelMembership[]>;
}

export interface LabelReconcileResult extends LabelSyncResult {
  labelsRead: number;
  membershipsRead: number;
  dryRun: boolean;
}

export class LabelSourceUnavailableError extends Error {
  constructor() { super('No WhatsApp label source is configured in this runtime'); this.name = 'LabelSourceUnavailableError'; }
}

export async function reconcileLabels(
  deps: {
    source?: LabelSource;
    crmStore: Pick<CrmStore, 'listTags' | 'getContactTags' | 'findOrCreateTag' | 'addTagToContact'>;
    /** The chats the CRM knows, supplied by the caller: a dossier is the CRM's own proof of a contact. */
    knownChats: ReadonlySet<string>;
  },
  options: { dryRun?: boolean } = {}
): Promise<LabelReconcileResult> {
  const source = deps.source;
  if (!source) throw new LabelSourceUnavailableError();
  const [labels, memberships] = await Promise.all([source.readLabels(), source.readMemberships()]);

  // A known chat with no tags yet is exactly the case this pass exists for, so the tag view
  // is read for every known chat rather than deciding membership from the tags themselves.
  const tagsByChat = new Map<string, readonly string[]>();
  for (const membership of memberships) {
    if (!deps.knownChats.has(membership.chatId) || tagsByChat.has(membership.chatId)) continue;
    tagsByChat.set(membership.chatId, deps.crmStore.getContactTags(membership.chatId).map((tag) => tag.name));
  }

  const plan = planLabelSync({
    labels,
    memberships,
    tags: deps.crmStore.listTags(),
    tagsByChat,
    knownChats: deps.knownChats,
  });
  const applied = applyLabelSync(deps.crmStore, plan, options.dryRun ? { dryRun: true } : {});
  return { ...applied, labelsRead: labels.length, membershipsRead: memberships.length, dryRun: options.dryRun === true };
}
