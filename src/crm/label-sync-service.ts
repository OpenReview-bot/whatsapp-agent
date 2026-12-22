/**
 * #502: the two-way label/tag sync as one service — the piece that turns
 * slice 1's planner into a running feature.
 *
 * Three triggers, one serialized queue so they can never interleave into a
 * loop:
 *  - phone events (`labels.edit` / `labels.association`, normalized by the
 *    transport) apply incrementally to the CRM and emit catalog events;
 *  - CRM tag mutations (the store's `onTagMutation` hook — routes,
 *    automations, MCP, and CSV import all write through the store) push to
 *    the phone: create/rename/delete labels, attach/detach chats;
 *  - reconcile passes (manual route, on-connect initial pass, periodic)
 *    run pull-then-push over both planners and merge their conflicts.
 *
 * Conflict policy (issue scope, stated once): CRM wins on rename, union on
 * association. Explicit removals propagate in both directions; bulk
 * reconcile never removes, because it cannot tell "removed over there"
 * from "not synced yet". A tag is never deleted by sync, and a label is
 * only deleted when its tag was deleted in the CRM.
 *
 * Echo safety: our own phone writes echo back as label events. The registry
 * reports no change for an identical re-emission, and link snapshots make
 * the rest no-ops, so an echo can never re-trigger a write.
 */
import {
  mapLabelAssociationChanged,
  mapLabelCreated,
  mapLabelUpdated,
  type CatalogEmission,
  type CatalogSource,
} from '../domain/event-catalog';
import { logEvent } from '../observability/safe-log';
import type { BaileysLabelRegistry, LabelRegistryChange, NormalizedLabelEvent } from '../transport/label-events';
import { labelColorId } from '../transport/label-events';
import { TagRenameError, type CrmStore, type LabelLink, type TagMutation } from './crm-store';
import { applyLabelPush, planLabelPush, type LabelPushResult, type LabelWriter } from './label-push';
import { LabelSourceUnavailableError, reconcileLabels, type LabelReconcileResult } from './label-reconcile';
import type { CrmTag } from './types';

export type LabelSyncDirection = 'two-way' | 'pull' | 'push';

export interface LabelSyncConflict {
  code: string;
  detail: string;
  at: number;
}

export interface LabelSyncReconcileResult {
  dryRun: boolean;
  direction: LabelSyncDirection;
  pull?: LabelReconcileResult & { renamesAdopted: number };
  push?: LabelPushResult | { unsupported: true };
  conflicts: LabelSyncConflict[];
}

export interface LabelSyncStatus {
  supported: boolean;
  transport: 'baileys' | 'meta-cloud';
  hydrated: boolean;
  labels: Array<{
    labelId: string;
    name: string;
    color?: string;
    tagId?: string;
    tagName?: string;
    memberCount: number;
  }>;
  unlinkedTags: number;
  lastReconcile?: {
    at: number;
    dryRun: boolean;
    direction: LabelSyncDirection;
    tagsCreated: number;
    labelsCreated: number;
    labelsRenamed: number;
    associationsAdded: number;
    conflictCount: number;
  };
  recentConflicts: LabelSyncConflict[];
  lastError?: string;
}

export interface LabelSyncServiceDeps {
  registry: BaileysLabelRegistry;
  /** Absent when the socket port cannot write labels: push reports unsupported, pull still runs. */
  writer?: LabelWriter;
  crmStore: CrmStore;
  knownChats: () => ReadonlySet<string>;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
  publishSse?: (event: 'label_sync', data: unknown) => void;
  transport: 'baileys' | 'meta-cloud';
  now?: () => number;
}

const MAX_RECENT_CONFLICTS = 20;
const nameKey = (name: string): string => name.trim().toLowerCase();

export class LabelSyncService {
  private readonly deps: LabelSyncServiceDeps;
  private chain: Promise<void> = Promise.resolve();
  private inFlightReconcile: Promise<LabelSyncReconcileResult> | undefined;
  private periodicTimer: ReturnType<typeof setInterval> | undefined;
  private readonly recentConflicts: LabelSyncConflict[] = [];
  private lastReconcileSummary: LabelSyncStatus['lastReconcile'];
  private lastError: string | undefined;

  constructor(deps: LabelSyncServiceDeps) {
    this.deps = deps;
  }

  private get store(): CrmStore {
    return this.deps.crmStore;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Serializes events, mutations, and reconciles; resolves when the queue drains. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  whenIdle(): Promise<void> {
    return this.chain;
  }

  private recordConflict(code: string, detail: string): void {
    this.recentConflicts.push({ code, detail, at: this.now() });
    if (this.recentConflicts.length > MAX_RECENT_CONFLICTS) {
      this.recentConflicts.splice(0, this.recentConflicts.length - MAX_RECENT_CONFLICTS);
    }
  }

  private fail(context: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.lastError = `${context}: ${message}`;
    logEvent('warn', 'label_sync_failed', { context, error: message });
    this.deps.publishSse?.('label_sync', { state: 'error', context, error: message });
  }

  private tagsById(): Map<string, CrmTag> {
    return new Map(this.store.listTags(500).map((tag) => [tag.id, tag]));
  }

  // --- Phone events -------------------------------------------------------

  handleLabelEvent(event: NormalizedLabelEvent): Promise<void> {
    return this.enqueue(async () => {
      try {
        const change = this.deps.registry.apply(event);
        if (change) await this.applyRegistryChange(change);
      } catch (error) {
        this.fail('label_event', error);
      }
    });
  }

  private async applyRegistryChange(change: LabelRegistryChange): Promise<void> {
    switch (change.type) {
      case 'label_created': {
        const tag = this.ensureTagForLabel(change.label.id, change.label.name, change.label.color);
        this.deps.emitCatalog(mapLabelCreated({
          labelId: change.label.id,
          name: change.label.name,
          ...(tag ? { tagId: tag.id } : {}),
        }), 'baileys');
        return;
      }
      case 'label_renamed': {
        await this.applyPhoneRename(change.label.id, change.label.name, change.previousName);
        return;
      }
      case 'label_recolored': {
        const link = this.store.getLabelLinkByLabel(change.label.id);
        this.deps.emitCatalog(mapLabelUpdated({
          labelId: change.label.id,
          name: change.label.name,
          change: 'recolored',
          ...(link ? { tagId: link.tagId } : {}),
        }), 'baileys');
        return;
      }
      case 'label_deleted': {
        const link = this.store.getLabelLinkByLabel(change.labelId);
        if (link) {
          this.store.deleteLabelLink(change.labelId);
          this.recordConflict('label_deleted_tag_kept', change.previousName);
        }
        this.deps.emitCatalog(mapLabelUpdated({
          labelId: change.labelId,
          name: change.previousName,
          change: 'deleted',
          ...(link ? { tagId: link.tagId } : {}),
        }), 'baileys');
        return;
      }
      case 'association_added': {
        this.applyAssociation(change.chatId, change.labelId, 'added');
        return;
      }
      case 'association_removed': {
        this.applyAssociation(change.chatId, change.labelId, 'removed');
        return;
      }
    }
  }

  /** Finds or creates the tag for a phone label and (re)links them. */
  private ensureTagForLabel(labelId: string, labelName: string, color?: string): CrmTag | undefined {
    const link = this.store.getLabelLinkByLabel(labelId);
    if (link) {
      const tag = this.tagsById().get(link.tagId);
      if (tag) return tag;
    }
    const tag = this.store.withTagMutationsSuppressed(() => this.store.findOrCreateTag(labelName, color));
    this.store.upsertLabelLink({ labelId, tagId: tag.id, labelName, tagName: tag.name });
    return tag;
  }

  private async applyPhoneRename(labelId: string, newName: string, previousName: string): Promise<void> {
    const link = this.store.getLabelLinkByLabel(labelId);
    if (!link) {
      const tag = this.ensureTagForLabel(labelId, newName);
      this.deps.emitCatalog(mapLabelUpdated({
        labelId, name: newName, previousName, change: 'renamed', ...(tag ? { tagId: tag.id } : {}),
      }), 'baileys');
      return;
    }
    const tag = this.tagsById().get(link.tagId);
    if (!tag) {
      this.store.deleteLabelLink(labelId);
      this.ensureTagForLabel(labelId, newName);
      return;
    }
    this.deps.emitCatalog(mapLabelUpdated({
      labelId, name: newName, previousName, change: 'renamed', tagId: tag.id,
    }), 'baileys');
    if (nameKey(tag.name) === nameKey(newName)) {
      this.store.upsertLabelLink({ labelId, tagId: tag.id, labelName: newName, tagName: tag.name });
      return;
    }
    if (nameKey(tag.name) === nameKey(link.tagName)) {
      // Only the phone renamed: the tag follows.
      try {
        this.store.withTagMutationsSuppressed(() => { this.store.renameTag(tag.id, newName); });
        this.store.upsertLabelLink({ labelId, tagId: tag.id, labelName: newName, tagName: newName });
      } catch (error) {
        if (error instanceof TagRenameError && error.code === 'conflict') {
          this.recordConflict('ambiguous_crm_tag', newName);
          return;
        }
        throw error;
      }
      return;
    }
    // Both sides renamed since the snapshot: CRM wins, push the tag name back.
    this.recordConflict('rename_conflict_crm_wins', link.tagName);
    if (this.deps.writer) {
      await this.deps.writer.upsertLabel({ id: labelId, name: tag.name });
      this.noteOwnLabelWrite({ id: labelId, name: tag.name });
      this.store.upsertLabelLink({ labelId, tagId: tag.id, labelName: tag.name, tagName: tag.name });
      this.deps.emitCatalog(mapLabelUpdated({
        labelId, name: tag.name, previousName: newName, change: 'renamed', tagId: tag.id,
      }), 'crm');
    }
  }

  private applyAssociation(chatId: string, labelId: string, change: 'added' | 'removed'): void {
    const label = this.deps.registry.labelById(labelId);
    if (!label) {
      this.recordConflict('unknown_label_membership', labelId);
      return;
    }
    if (!this.deps.knownChats().has(chatId)) {
      this.recordConflict('unknown_contact', chatId);
      return;
    }
    const tag = this.ensureTagForLabel(labelId, label.name, label.color);
    if (!tag) return;
    const alreadyTagged = this.store.getContactTags(chatId).some((entry) => entry.id === tag.id);
    if (change === 'added') {
      this.store.withTagMutationsSuppressed(() => { this.store.addTagToContact(chatId, tag.name); });
    } else {
      this.store.withTagMutationsSuppressed(() => { this.store.removeTagFromContact(chatId, tag.id); });
    }
    this.deps.emitCatalog(mapLabelAssociationChanged({
      chatId, labelId, name: label.name, change, tagId: tag.id,
    }), 'baileys');
    if (change === 'added' && !alreadyTagged) {
      this.deps.emitCatalog({ event: 'contact.tagged', data: { chatId, tag: tag.name } }, 'crm');
    }
  }

  // --- CRM mutations ------------------------------------------------------

  handleTagMutation(mutation: TagMutation): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.applyTagMutation(mutation);
      } catch (error) {
        this.fail('tag_mutation', error);
      }
    });
  }

  /**
   * Records a write the transport just confirmed into the registry, so the
   * app-state echo that follows is a no-op and the next reconcile plans
   * against the truth instead of re-creating what we already created.
   */
  private noteOwnLabelWrite(label: { id: string; name: string; colorId?: number; deleted?: boolean }): void {
    this.deps.registry.apply({
      kind: 'label_edit',
      label: {
        id: label.id,
        name: label.name,
        ...(label.colorId !== undefined ? { colorId: label.colorId } : {}),
        deleted: label.deleted === true,
      },
    });
  }

  private noteOwnAssociation(chatId: string, labelId: string, change: 'add' | 'remove'): void {
    this.deps.registry.apply({ kind: 'association', chatId, labelId, change });
  }

  private requireWriter(): LabelWriter {
    if (!this.deps.writer) {
      throw new Error('WhatsApp labels are not supported by this transport; CRM tags stay local');
    }
    return this.deps.writer;
  }

  /** Creates (or claims) the phone label for a tag; returns its label id. */
  private async ensureLabelForTag(tag: CrmTag): Promise<string> {
    const writer = this.requireWriter();
    const link = this.store.getLabelLinkByTag(tag.id);
    if (link) return link.labelId;
    const byName = this.deps.registry.readLabels().find((label) => nameKey(label.name) === nameKey(tag.name));
    if (byName && !this.store.getLabelLinkByLabel(byName.id)) {
      this.store.upsertLabelLink({ labelId: byName.id, tagId: tag.id, labelName: byName.name, tagName: tag.name });
      return byName.id;
    }
    const colorId = labelColorId(tag.color);
    await writer.upsertLabel({ id: tag.id, name: tag.name, ...(colorId !== undefined ? { colorId } : {}) });
    this.noteOwnLabelWrite({ id: tag.id, name: tag.name, ...(colorId !== undefined ? { colorId } : {}) });
    this.store.upsertLabelLink({ labelId: tag.id, tagId: tag.id, labelName: tag.name, tagName: tag.name });
    this.deps.emitCatalog(mapLabelCreated({ labelId: tag.id, name: tag.name, tagId: tag.id }), 'crm');
    return tag.id;
  }

  private async applyTagMutation(mutation: TagMutation): Promise<void> {
    switch (mutation.type) {
      case 'tag_created': {
        await this.ensureLabelForTag(mutation.tag);
        return;
      }
      case 'tag_renamed': {
        const writer = this.requireWriter();
        const link = this.store.getLabelLinkByTag(mutation.tag.id);
        const byPreviousName = link
          ? undefined
          : this.deps.registry.readLabels().find((label) => nameKey(label.name) === nameKey(mutation.previousName));
        const labelId = link?.labelId ?? byPreviousName?.id;
        if (!labelId) {
          await this.ensureLabelForTag(mutation.tag);
          return;
        }
        await writer.upsertLabel({ id: labelId, name: mutation.tag.name });
        this.noteOwnLabelWrite({ id: labelId, name: mutation.tag.name });
        this.store.upsertLabelLink({
          labelId, tagId: mutation.tag.id, labelName: mutation.tag.name, tagName: mutation.tag.name,
        });
        this.deps.emitCatalog(mapLabelUpdated({
          labelId,
          name: mutation.tag.name,
          previousName: mutation.previousName,
          change: 'renamed',
          tagId: mutation.tag.id,
        }), 'crm');
        return;
      }
      case 'tag_deleted': {
        if (!mutation.labelId) return;
        const writer = this.requireWriter();
        await writer.upsertLabel({ id: mutation.labelId, name: mutation.name, deleted: true });
        this.noteOwnLabelWrite({ id: mutation.labelId, name: mutation.name, deleted: true });
        this.deps.emitCatalog(mapLabelUpdated({
          labelId: mutation.labelId, name: mutation.name, change: 'deleted', tagId: mutation.tagId,
        }), 'crm');
        return;
      }
      case 'contact_tag_added': {
        const writer = this.requireWriter();
        const labelId = await this.ensureLabelForTag(mutation.tag);
        await writer.addChatLabel(mutation.chatId, labelId);
        this.noteOwnAssociation(mutation.chatId, labelId, 'add');
        this.deps.emitCatalog(mapLabelAssociationChanged({
          chatId: mutation.chatId, labelId, name: mutation.tag.name, change: 'added', tagId: mutation.tag.id,
        }), 'crm');
        return;
      }
      case 'contact_tag_removed': {
        const writer = this.requireWriter();
        const link = this.store.getLabelLinkByTag(mutation.tagId);
        if (!link) return;
        await writer.removeChatLabel(mutation.chatId, link.labelId);
        this.noteOwnAssociation(mutation.chatId, link.labelId, 'remove');
        this.deps.emitCatalog(mapLabelAssociationChanged({
          chatId: mutation.chatId, labelId: link.labelId, name: mutation.tagName, change: 'removed', tagId: mutation.tagId,
        }), 'crm');
        return;
      }
      case 'contact_tags_set': {
        const writer = this.requireWriter();
        for (const tag of mutation.tags) {
          if (!mutation.addedTagIds.includes(tag.id)) continue;
          const labelId = await this.ensureLabelForTag(tag);
          await writer.addChatLabel(mutation.chatId, labelId);
          this.noteOwnAssociation(mutation.chatId, labelId, 'add');
          this.deps.emitCatalog(mapLabelAssociationChanged({
            chatId: mutation.chatId, labelId, name: tag.name, change: 'added', tagId: tag.id,
          }), 'crm');
        }
        for (const tagId of mutation.removedTagIds) {
          const link = this.store.getLabelLinkByTag(tagId);
          if (!link) continue;
          await writer.removeChatLabel(mutation.chatId, link.labelId);
          this.noteOwnAssociation(mutation.chatId, link.labelId, 'remove');
          this.deps.emitCatalog(mapLabelAssociationChanged({
            chatId: mutation.chatId, labelId: link.labelId, name: link.tagName, change: 'removed', tagId,
          }), 'crm');
        }
        return;
      }
    }
  }

  // --- Reconcile ----------------------------------------------------------

  reconcile(options: { dryRun?: boolean; direction?: LabelSyncDirection } = {}): Promise<LabelSyncReconcileResult> {
    if (this.inFlightReconcile) return this.inFlightReconcile;
    const run = this.enqueue(() => this.runReconcile(options));
    this.inFlightReconcile = run;
    const clearInFlight = (): void => {
      if (this.inFlightReconcile === run) this.inFlightReconcile = undefined;
    };
    void run.then(clearInFlight, clearInFlight);
    return run;
  }

  private async runReconcile(options: { dryRun?: boolean; direction?: LabelSyncDirection }): Promise<LabelSyncReconcileResult> {
    if (!this.deps.registry.hydrated) throw new LabelSourceUnavailableError();
    const dryRun = options.dryRun === true;
    const direction = options.direction ?? 'two-way';
    const conflicts: LabelSyncConflict[] = [];
    const seenConflicts = new Set<string>();
    const addConflict = (code: string, detail: string) => {
      const key = `${code}\u0000${detail}`;
      if (seenConflicts.has(key)) return;
      seenConflicts.add(key);
      conflicts.push({ code, detail, at: this.now() });
      if (!dryRun) this.recordConflict(code, detail);
    };

    let pull: LabelSyncReconcileResult['pull'];
    if (direction !== 'push') {
      pull = await this.runPull(dryRun, addConflict);
    }

    let push: LabelSyncReconcileResult['push'];
    if (direction !== 'pull') {
      push = await this.runPush(dryRun, addConflict);
    }

    const result: LabelSyncReconcileResult = {
      dryRun,
      direction,
      ...(pull ? { pull } : {}),
      ...(push ? { push } : {}),
      conflicts,
    };
    if (!dryRun) {
      this.lastReconcileSummary = {
        at: this.now(),
        dryRun,
        direction,
        tagsCreated: pull?.tagsCreated ?? 0,
        labelsCreated: push && !('unsupported' in push) ? push.labelsCreated : 0,
        labelsRenamed: push && !('unsupported' in push) ? push.labelsRenamed : 0,
        associationsAdded: (pull?.associationsAdded ?? 0) + (push && !('unsupported' in push) ? push.associationsAdded : 0),
        conflictCount: conflicts.length,
      };
      this.deps.publishSse?.('label_sync', { state: 'reconciled', ...this.lastReconcileSummary });
    }
    return result;
  }

  private async runPull(
    dryRun: boolean,
    addConflict: (code: string, detail: string) => void,
  ): Promise<LabelReconcileResult & { renamesAdopted: number }> {
    // Link-aware rename adoption first, so the name-based planner below sees
    // consistent names: phone-only renames move the tag; both-renamed is a
    // conflict the push half resolves in the CRM's favor.
    let renamesAdopted = 0;
    for (const link of this.store.listLabelLinks()) {
      const label = this.deps.registry.labelById(link.labelId);
      const tag = this.tagsById().get(link.tagId);
      if (!label) {
        addConflict('label_deleted_tag_kept', link.labelName);
        if (!dryRun) this.store.deleteLabelLink(link.labelId);
        continue;
      }
      if (!tag) {
        if (!dryRun) this.store.deleteLabelLink(link.labelId);
        continue;
      }
      const phoneRenamed = nameKey(label.name) !== nameKey(link.labelName);
      const crmRenamed = nameKey(tag.name) !== nameKey(link.tagName);
      if (phoneRenamed && crmRenamed && nameKey(label.name) !== nameKey(tag.name)) {
        addConflict('rename_conflict_crm_wins', link.tagName);
      } else if (phoneRenamed && !crmRenamed) {
        renamesAdopted += 1;
        if (!dryRun) {
          try {
            this.store.withTagMutationsSuppressed(() => { this.store.renameTag(tag.id, label.name); });
            this.store.upsertLabelLink({ labelId: label.id, tagId: tag.id, labelName: label.name, tagName: label.name });
            this.deps.emitCatalog(mapLabelUpdated({
              labelId: label.id, name: label.name, previousName: link.labelName, change: 'renamed', tagId: tag.id,
            }), 'baileys');
          } catch (error) {
            if (error instanceof TagRenameError && error.code === 'conflict') {
              addConflict('ambiguous_crm_tag', label.name);
            } else {
              throw error;
            }
          }
        }
      }
    }

    const source = {
      readLabels: async () => this.deps.registry.readLabels(),
      readMemberships: async () => this.deps.registry.readMemberships(),
    };
    const pulled = await this.store.withTagMutationsSuppressed(() =>
      reconcileLabels(
        { source, crmStore: this.store, knownChats: this.deps.knownChats() },
        dryRun ? { dryRun: true } : {},
      ));
    for (const conflict of pulled.conflicts) addConflict(conflict.code, conflict.detail);

    if (!dryRun) {
      // Persist links for unambiguous name matches the planner just used, so
      // future renames resolve by identity instead of by name.
      const tags = this.store.listTags(500);
      for (const label of this.deps.registry.readLabels()) {
        if (this.store.getLabelLinkByLabel(label.id)) continue;
        const matches = tags.filter((tag) => nameKey(tag.name) === nameKey(label.name));
        const tag = matches.length === 1 ? matches[0] : undefined;
        if (tag && !this.store.getLabelLinkByTag(tag.id)) {
          this.store.upsertLabelLink({ labelId: label.id, tagId: tag.id, labelName: label.name, tagName: tag.name });
        }
      }
    }
    return { ...pulled, renamesAdopted };
  }

  private async runPush(
    dryRun: boolean,
    addConflict: (code: string, detail: string) => void,
  ): Promise<LabelPushResult | { unsupported: true }> {
    if (!this.deps.writer) return { unsupported: true };
    const plan = planLabelPush({
      tags: this.store.listTags(500),
      tagsByChat: this.store.listAllContactTagNames(),
      labels: this.deps.registry.readLabels(),
      memberships: this.deps.registry.readMemberships(),
      links: this.store.listLabelLinks(),
      knownChats: this.deps.knownChats(),
    });
    const result = await applyLabelPush(this.deps.writer, plan, dryRun ? { dryRun: true } : {});
    for (const conflict of result.conflicts) addConflict(conflict.code, conflict.detail);
    if (!dryRun) {
      for (const link of result.appliedLinks) this.store.upsertLabelLink(link);
      for (const entry of plan.createLabels) {
        if (result.failures.some((failure) => failure.labelId === entry.labelId)) continue;
        this.noteOwnLabelWrite({ id: entry.labelId, name: entry.name, ...(entry.colorId !== undefined ? { colorId: entry.colorId } : {}) });
        this.deps.emitCatalog(mapLabelCreated({ labelId: entry.labelId, name: entry.name, tagId: entry.tagId }), 'crm');
      }
      for (const entry of plan.renameLabels) {
        if (result.failures.some((failure) => failure.labelId === entry.labelId)) continue;
        this.noteOwnLabelWrite({ id: entry.labelId, name: entry.to });
        this.deps.emitCatalog(mapLabelUpdated({
          labelId: entry.labelId, name: entry.to, previousName: entry.from, change: 'renamed', tagId: entry.tagId,
        }), 'crm');
      }
      for (const entry of plan.associate) {
        if (result.failures.some((failure) => failure.labelId === entry.labelId && failure.chatId === entry.chatId)) continue;
        if (result.failures.some((failure) => failure.labelId === entry.labelId && failure.op !== 'associate')) continue;
        this.noteOwnAssociation(entry.chatId, entry.labelId, 'add');
      }
      for (const failure of result.failures) {
        this.fail('label_push', new Error(`${failure.op} ${failure.labelId}: ${failure.error}`));
      }
    }
    return result;
  }

  // --- Triggers & status --------------------------------------------------

  /** Socket reached `connected`: labels have synced; run the initial pass. */
  notifyConnected(): void {
    this.deps.registry.markHydrated();
    void this.reconcile({}).catch((error: unknown) => {
      if (!(error instanceof LabelSourceUnavailableError)) this.fail('initial_reconcile', error);
    });
  }

  startPeriodic(intervalMs: number): void {
    this.stopPeriodic();
    this.periodicTimer = setInterval(() => {
      void this.reconcile({}).catch((error: unknown) => {
        if (!(error instanceof LabelSourceUnavailableError)) this.fail('periodic_reconcile', error);
      });
    }, intervalMs);
    this.periodicTimer.unref?.();
  }

  stopPeriodic(): void {
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.periodicTimer = undefined;
  }

  status(): LabelSyncStatus {
    const links = this.store.listLabelLinks();
    const linkByLabel = new Map(links.map((link) => [link.labelId, link]));
    const tags = this.tagsById();
    const labels = this.deps.registry.readLabels().map((label) => {
      const link: LabelLink | undefined = linkByLabel.get(label.id);
      const tag = link ? tags.get(link.tagId) : undefined;
      const row: LabelSyncStatus['labels'][number] = {
        labelId: label.id,
        name: label.name,
        memberCount: this.deps.registry.memberCount(label.id),
      };
      if (label.color) row.color = label.color;
      if (tag) {
        row.tagId = tag.id;
        row.tagName = tag.name;
      }
      return row;
    });
    const linkedTagIds = new Set(links.map((link) => link.tagId));
    return {
      supported: this.deps.writer !== undefined,
      transport: this.deps.transport,
      hydrated: this.deps.registry.hydrated,
      labels,
      unlinkedTags: [...tags.keys()].filter((tagId) => !linkedTagIds.has(tagId)).length,
      ...(this.lastReconcileSummary ? { lastReconcile: this.lastReconcileSummary } : {}),
      recentConflicts: [...this.recentConflicts],
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }
}
