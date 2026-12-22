import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CrmStore, TagRenameError, type TagMutation } from '../src/crm/crm-store';

const CHAT = '201001234567@s.whatsapp.net';

function freshStore(): CrmStore {
  return new CrmStore(new Database(':memory:'));
}

describe('#502 CRM tag rename', () => {
  test('renames a tag and reports the previous name', () => {
    const store = freshStore();
    const tag = store.findOrCreateTag('VIP');
    const result = store.renameTag(tag.id, 'Gold');
    expect(result.tag.name).toBe('Gold');
    expect(result.previousName).toBe('VIP');
    expect(store.listTags().map((entry) => entry.name)).toEqual(['Gold']);
  });

  test('renaming keeps contact associations (same tag id)', () => {
    const store = freshStore();
    store.addTagToContact(CHAT, 'VIP');
    const tag = store.listTags()[0];
    if (!tag) throw new Error('tag expected');
    store.renameTag(tag.id, 'Gold');
    expect(store.getContactTags(CHAT).map((entry) => entry.name)).toEqual(['Gold']);
  });

  test('a rename onto another tag name is a conflict, not a silent merge', () => {
    const store = freshStore();
    const vip = store.findOrCreateTag('VIP');
    store.findOrCreateTag('gold');
    let caught: unknown;
    try {
      store.renameTag(vip.id, 'Gold');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TagRenameError);
    if (caught instanceof TagRenameError) expect(caught.code).toBe('conflict');
    expect(store.listTags().map((entry) => entry.name).toSorted()).toEqual(['VIP', 'gold']);
  });

  test('renaming to the same name (case change only) is allowed', () => {
    const store = freshStore();
    const tag = store.findOrCreateTag('vip');
    const result = store.renameTag(tag.id, 'VIP');
    expect(result.tag.name).toBe('VIP');
    expect(result.previousName).toBe('vip');
  });

  test('an unknown tag id is not_found and a blank name is invalid', () => {
    const store = freshStore();
    expect(() => store.renameTag('missing', 'Gold')).toThrow(TagRenameError);
    const tag = store.findOrCreateTag('VIP');
    let caught: unknown;
    try {
      store.renameTag(tag.id, '   ');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TagRenameError);
    if (caught instanceof TagRenameError) expect(caught.code).toBe('invalid');
  });
});

describe('#502 label link persistence', () => {
  test('links round-trip and survive a store restart on the same database', () => {
    const db = new Database(':memory:');
    const store = new CrmStore(db);
    const tag = store.findOrCreateTag('VIP');
    store.upsertLabelLink({ labelId: '7', tagId: tag.id, labelName: 'VIP', tagName: 'VIP' });
    expect(store.getLabelLinkByLabel('7')).toMatchObject({ labelId: '7', tagId: tag.id, labelName: 'VIP', tagName: 'VIP' });
    expect(store.getLabelLinkByTag(tag.id)?.labelId).toBe('7');

    const restarted = new CrmStore(db);
    expect(restarted.listLabelLinks()).toHaveLength(1);

    store.upsertLabelLink({ labelId: '7', tagId: tag.id, labelName: 'Gold', tagName: 'Gold' });
    expect(store.listLabelLinks()).toHaveLength(1);
    expect(store.getLabelLinkByLabel('7')?.labelName).toBe('Gold');

    expect(store.deleteLabelLink('7')).toBe(true);
    expect(store.listLabelLinks()).toEqual([]);
    expect(store.deleteLabelLink('7')).toBe(false);
  });

  test('deleting a tag removes its label link', () => {
    const store = freshStore();
    const tag = store.findOrCreateTag('VIP');
    store.upsertLabelLink({ labelId: '7', tagId: tag.id, labelName: 'VIP', tagName: 'VIP' });
    expect(store.deleteTag(tag.id)).toBe(true);
    expect(store.listLabelLinks()).toEqual([]);
  });
});

describe('#502 tag mutation hook', () => {
  test('fires for create, rename, contact add/remove, set, and delete — after the write', async () => {
    const store = freshStore();
    const mutations: TagMutation[] = [];
    store.onTagMutation = (mutation) => { mutations.push(mutation); };

    const tag = store.findOrCreateTag('VIP');
    store.findOrCreateTag('VIP'); // existing: no second creation event
    store.addTagToContact(CHAT, 'VIP');
    store.addTagToContact(CHAT, 'VIP'); // already associated: no duplicate event
    store.renameTag(tag.id, 'Gold');
    store.setContactTags(CHAT, ['Gold', 'Wholesale']);
    store.removeTagFromContact(CHAT, tag.id);
    store.deleteTag(tag.id);
    await Bun.sleep(0); // hook delivery is deferred to a microtask

    expect(mutations.map((mutation) => mutation.type)).toEqual([
      'tag_created',
      'contact_tag_added',
      'tag_renamed',
      'contact_tags_set',
      'contact_tag_removed',
      'tag_deleted',
    ]);
    const renamed = mutations.find((mutation) => mutation.type === 'tag_renamed');
    expect(renamed).toMatchObject({ previousName: 'VIP', tag: { name: 'Gold' } });
    const set = mutations.find((mutation) => mutation.type === 'contact_tags_set');
    expect(set).toMatchObject({ chatId: CHAT });
    if (set?.type === 'contact_tags_set') {
      expect(set.tags.map((entry) => entry.name).toSorted()).toEqual(['Gold', 'Wholesale']);
      expect(set.removedTagIds).toEqual([]);
    }
    const deleted = mutations.find((mutation) => mutation.type === 'tag_deleted');
    expect(deleted).toMatchObject({ tagId: tag.id, name: 'Gold' });
  });

  test('suppressed mutations do not fire (sync applies its own writes)', async () => {
    const store = freshStore();
    const mutations: TagMutation[] = [];
    store.onTagMutation = (mutation) => { mutations.push(mutation); };
    store.withTagMutationsSuppressed(() => {
      store.addTagToContact(CHAT, 'VIP');
    });
    store.addTagToContact(CHAT, 'Wholesale');
    await Bun.sleep(0);
    expect(mutations.map((mutation) => mutation.type)).toEqual(['tag_created', 'contact_tag_added']);
    const added = mutations.find((mutation) => mutation.type === 'contact_tag_added');
    expect(added).toMatchObject({ tag: { name: 'Wholesale' } });
  });
});
