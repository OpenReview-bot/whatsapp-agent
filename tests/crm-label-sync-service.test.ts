import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CrmStore } from '../src/crm/crm-store';
import { LabelSyncService } from '../src/crm/label-sync-service';
import { LabelSourceUnavailableError } from '../src/crm/label-reconcile';
import { BaileysLabelRegistry, type NormalizedLabelEvent } from '../src/transport/label-events';
import type { LabelWriter } from '../src/crm/label-push';
import type { CatalogEmission, CatalogSource } from '../src/domain/event-catalog';

const CHAT = '201001234567@s.whatsapp.net';
const UNKNOWN = '201009999999@s.whatsapp.net';

function harness(options: { withWriter?: boolean; hydrated?: boolean } = {}) {
  const crmStore = new CrmStore(new Database(':memory:'));
  const registry = new BaileysLabelRegistry();
  if (options.hydrated !== false) registry.markHydrated();
  const writerCalls: string[] = [];
  const writer: LabelWriter = {
    upsertLabel: async (label) => { writerCalls.push(`upsert:${label.id}:${label.name}:${label.deleted ? 'deleted' : 'live'}`); },
    addChatLabel: async (chatId, labelId) => { writerCalls.push(`add:${chatId}:${labelId}`); },
    removeChatLabel: async (chatId, labelId) => { writerCalls.push(`remove:${chatId}:${labelId}`); },
  };
  const catalog: Array<{ emission: CatalogEmission; source: CatalogSource }> = [];
  const sse: Array<{ event: string; data: unknown }> = [];
  const service = new LabelSyncService({
    registry,
    writer: options.withWriter === false ? undefined : writer,
    crmStore,
    knownChats: () => new Set([CHAT]),
    emitCatalog: (emission, source) => { catalog.push({ emission, source }); },
    publishSse: (event, data) => { sse.push({ event, data }); },
    transport: 'baileys',
  });
  crmStore.onTagMutation = (mutation) => { void service.handleTagMutation(mutation); };
  const labelEvent = async (event: NormalizedLabelEvent) => { await service.handleLabelEvent(event); };
  // Tag mutations reach the service on a microtask (the store defers them
  // past commit); settle lets delivery land, then drains the service queue.
  const settle = async () => {
    await Bun.sleep(0);
    await service.whenIdle();
    await Bun.sleep(0);
    await service.whenIdle();
  };
  return { crmStore, registry, service, writerCalls, catalog, sse, labelEvent, settle };
}

describe('#502 label sync service — phone events drive the CRM', () => {
  test('a label created on the phone becomes a tag, linked, with a catalog event', async () => {
    const { crmStore, catalog, labelEvent } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 3, deleted: false } });
    const tags = crmStore.listTags();
    expect(tags.map((tag) => tag.name)).toEqual(['VIP']);
    expect(crmStore.getLabelLinkByLabel('7')).toMatchObject({ tagId: tags[0]?.id, labelName: 'VIP', tagName: 'VIP' });
    expect(catalog.map((entry) => entry.emission.event)).toEqual(['label.created']);
    expect(catalog[0]?.source).toBe('baileys');
  });

  test('association add/remove on the phone adds/removes the CRM tag', async () => {
    const { crmStore, catalog, labelEvent } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    await labelEvent({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    expect(crmStore.getContactTags(CHAT).map((tag) => tag.name)).toEqual(['VIP']);
    await labelEvent({ kind: 'association', chatId: CHAT, labelId: '7', change: 'remove' });
    expect(crmStore.getContactTags(CHAT)).toEqual([]);
    expect(catalog.map((entry) => entry.emission.event)).toEqual([
      'label.created',
      'label.association_changed',
      'contact.tagged',
      'label.association_changed',
    ]);
  });

  test('an association for an unknown chat is reported, never written', async () => {
    const { crmStore, service, labelEvent } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    await labelEvent({ kind: 'association', chatId: UNKNOWN, labelId: '7', change: 'add' });
    expect(crmStore.getContactTags(UNKNOWN)).toEqual([]);
    expect(service.status().recentConflicts).toContainEqual(
      expect.objectContaining({ code: 'unknown_contact', detail: UNKNOWN }),
    );
  });

  test('a phone rename renames the linked tag', async () => {
    const { crmStore, labelEvent } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'Gold', deleted: false } });
    expect(crmStore.listTags().map((tag) => tag.name)).toEqual(['Gold']);
    expect(crmStore.getLabelLinkByLabel('7')).toMatchObject({ labelName: 'Gold', tagName: 'Gold' });
  });

  test('both sides renamed: CRM wins, the label is pushed back, divergence reported', async () => {
    const { crmStore, service, writerCalls, labelEvent, settle } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    const tag = crmStore.listTags()[0];
    if (!tag) throw new Error('tag expected');
    // CRM renames first (propagates), then simulate the phone having renamed
    // from the old snapshot before the push landed: reset the link snapshot
    // to the pre-rename state and deliver the phone rename.
    crmStore.upsertLabelLink({ labelId: '7', tagId: tag.id, labelName: 'VIP', tagName: 'VIP' });
    crmStore.withTagMutationsSuppressed(() => { crmStore.renameTag(tag.id, 'Gold'); });
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'Premium', deleted: false } });
    await settle();
    expect(crmStore.listTags().map((entry) => entry.name)).toEqual(['Gold']);
    expect(writerCalls).toContain('upsert:7:Gold:live');
    expect(service.status().recentConflicts).toContainEqual(
      expect.objectContaining({ code: 'rename_conflict_crm_wins' }),
    );
  });

  test('a label deleted on the phone keeps the CRM tag and drops the link', async () => {
    const { crmStore, catalog, labelEvent } = harness();
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    await labelEvent({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: true } });
    expect(crmStore.listTags().map((tag) => tag.name)).toEqual(['VIP']);
    expect(crmStore.listLabelLinks()).toEqual([]);
    expect(catalog.at(-1)?.emission).toMatchObject({ event: 'label.updated', data: { change: 'deleted' } });
  });

  test('echoes of our own writes are no-ops (no loop, no duplicate catalog events)', async () => {
    const { crmStore, catalog, writerCalls, labelEvent, settle } = harness();
    const tag = crmStore.findOrCreateTag('VIP');
    await settle();
    expect(writerCalls).toEqual([`upsert:${tag.id}:VIP:live`]);
    const catalogBefore = catalog.length;
    // The phone echoes our label back through app-state sync.
    await labelEvent({ kind: 'label_edit', label: { id: tag.id, name: 'VIP', deleted: false } });
    await settle();
    expect(catalog.length).toBe(catalogBefore);
    expect(writerCalls).toHaveLength(1);
    expect(crmStore.listTags()).toHaveLength(1);
  });
});

describe('#502 label sync service — CRM mutations drive the phone', () => {
  test('creating and tagging in the CRM creates the label and association on the phone', async () => {
    const { crmStore, writerCalls, settle } = harness();
    const tag = crmStore.addTagToContact(CHAT, 'VIP');
    await settle();
    expect(writerCalls).toEqual([`upsert:${tag.id}:VIP:live`, `add:${CHAT}:${tag.id}`]);
    expect(crmStore.getLabelLinkByTag(tag.id)).toMatchObject({ labelId: tag.id, labelName: 'VIP', tagName: 'VIP' });
  });

  test('renaming a tag renames its label; removing a contact tag detaches the label', async () => {
    const { crmStore, writerCalls, settle } = harness();
    const tag = crmStore.addTagToContact(CHAT, 'VIP');
    await settle();
    crmStore.renameTag(tag.id, 'Gold');
    await settle();
    expect(writerCalls).toContain(`upsert:${tag.id}:Gold:live`);
    crmStore.removeTagFromContact(CHAT, tag.id);
    await settle();
    expect(writerCalls).toContain(`remove:${CHAT}:${tag.id}`);
  });

  test('deleting a tag deletes its label on the phone', async () => {
    const { crmStore, writerCalls, settle } = harness();
    const tag = crmStore.findOrCreateTag('VIP');
    await settle();
    crmStore.deleteTag(tag.id);
    await settle();
    expect(writerCalls).toContain(`upsert:${tag.id}:VIP:deleted`);
  });

  test('without a writer, mutations are recorded honestly and nothing pretends to sync', async () => {
    const { crmStore, service, settle } = harness({ withWriter: false });
    crmStore.findOrCreateTag('VIP');
    await settle();
    expect(service.status().lastError).toMatch(/not supported/i);
    expect(service.status().supported).toBe(false);
  });
});

describe('#502 label sync service — two-way reconcile', () => {
  test('pull then push: phone labels become tags and CRM tags become labels in one pass', async () => {
    const { crmStore, registry, service, writerCalls } = harness();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    crmStore.withTagMutationsSuppressed(() => { crmStore.addTagToContact(CHAT, 'Wholesale'); });

    const result = await service.reconcile({});
    expect(result.pull).toMatchObject({ tagsCreated: 1, associationsAdded: 1 });
    expect(result.push).toMatchObject({ labelsCreated: 1, associationsAdded: 1 });
    expect(crmStore.getContactTags(CHAT).map((tag) => tag.name).toSorted()).toEqual(['VIP', 'Wholesale']);
    expect(writerCalls.some((call) => call.startsWith('upsert:') && call.includes(':Wholesale:'))).toBe(true);
    expect(crmStore.listLabelLinks()).toHaveLength(2);

    const second = await service.reconcile({});
    expect(second.pull).toMatchObject({ tagsCreated: 0, associationsAdded: 0 });
    expect(second.push).toMatchObject({ labelsCreated: 0, labelsRenamed: 0, associationsAdded: 0 });
  });

  test('a dry run previews both directions and writes nothing', async () => {
    const { crmStore, registry, service, writerCalls } = harness();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    crmStore.withTagMutationsSuppressed(() => { crmStore.findOrCreateTag('Wholesale'); });
    const result = await service.reconcile({ dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.pull?.tagsCreated).toBe(1);
    expect(result.push).toMatchObject({ labelsCreated: 1 });
    expect(crmStore.listTags().map((tag) => tag.name)).toEqual(['Wholesale']);
    expect(writerCalls).toEqual([]);
    expect(crmStore.listLabelLinks()).toEqual([]);
  });

  test('reconcile refuses before the transport has synced labels once', async () => {
    const { service } = harness({ hydrated: false });
    expect(service.reconcile({})).rejects.toBeInstanceOf(LabelSourceUnavailableError);
  });

  test('direction pull skips the push half and direction push skips the pull half', async () => {
    const { crmStore, registry, service, writerCalls } = harness();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    const pullOnly = await service.reconcile({ direction: 'pull' });
    expect(pullOnly.push).toBeUndefined();
    expect(writerCalls).toEqual([]);
    crmStore.withTagMutationsSuppressed(() => { crmStore.findOrCreateTag('Wholesale'); });
    const pushOnly = await service.reconcile({ direction: 'push' });
    expect(pushOnly.pull).toBeUndefined();
    expect(pushOnly.push).toMatchObject({ labelsCreated: 1 });
  });

  test('status joins labels with their linked tags and member counts', async () => {
    const { registry, service } = harness();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    await service.reconcile({});
    const status = service.status();
    expect(status.supported).toBe(true);
    expect(status.hydrated).toBe(true);
    expect(status.labels).toEqual([
      expect.objectContaining({ labelId: '7', name: 'VIP', tagName: 'VIP', memberCount: 1 }),
    ]);
    expect(status.lastReconcile).toMatchObject({ direction: 'two-way', dryRun: false });
  });
});
