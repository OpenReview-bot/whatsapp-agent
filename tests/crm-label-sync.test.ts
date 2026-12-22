import { describe, expect, test } from 'bun:test';
import { applyLabelSync, parseWhatsAppLabels, planLabelSync, type CrmTagLike } from '../src/crm/label-sync';
import { reconcileLabels } from '../src/crm/label-reconcile';

const tags = (names: string[]): CrmTagLike[] =>
  names.map((name, index) => ({ id: `tag-${index}`, name, color: '#10b981' }));

describe('#502 label to tag reconciliation', () => {
  test('creates a tag for a label the CRM does not have, and links rather than duplicates on a name collision', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }, { id: 'L2', name: 'wholesale', color: '#ff0000' }],
      memberships: [],
      tags: tags(['vip']),
      tagsByChat: new Map(),
      knownChats: new Set(),
    });
    expect(plan.createTags).toEqual([{ labelId: 'L2', name: 'wholesale', color: '#ff0000' }]);
    expect(plan.conflicts).toEqual([]);
  });

  test('association is a union: it adds what is missing and never proposes a removal', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }, { id: 'L2', name: 'Wholesale' }],
      memberships: [
        { labelId: 'L1', chatId: 'a@s.whatsapp.net' },
        { labelId: 'L1', chatId: 'b@s.whatsapp.net' },
        { labelId: 'L2', chatId: 'a@s.whatsapp.net' },
      ],
      tags: tags(['VIP', 'Wholesale']),
      tagsByChat: new Map([
        ['a@s.whatsapp.net', ['VIP']],
        ['b@s.whatsapp.net', []],
      ]),
      knownChats: new Set(['a@s.whatsapp.net', 'b@s.whatsapp.net']),
    });
    expect(plan.associate.map((entry) => `${entry.chatId}:${entry.tagName}`)).toEqual([
      'b@s.whatsapp.net:VIP',
      'a@s.whatsapp.net:Wholesale',
    ]);
    expect(plan.alreadyAssociated).toBe(1);
    // No operation in the plan removes anything.
    expect(JSON.stringify(plan)).not.toContain('remove');
  });

  test('reports a duplicate label name instead of letting two labels own one tag', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }, { id: 'L2', name: 'vip' }],
      memberships: [{ labelId: 'L2', chatId: 'a@s.whatsapp.net' }],
      tags: tags(['VIP']),
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(plan.conflicts).toEqual([{ code: 'duplicate_label_name', detail: 'vip' }]);
    // Two labels with one name cannot be told apart, so neither one is associated.
    expect(plan.associate).toEqual([]);
  });

  test('reports an unusable label and a membership for a label it never saw', () => {
    const plan = planLabelSync({
      labels: [{ id: '', name: 'Broken' }, { id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L9', chatId: 'a@s.whatsapp.net' }],
      tags: [],
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(plan.conflicts).toEqual([
      { code: 'invalid_label', detail: '(no id)' },
      { code: 'unknown_label_membership', detail: 'L9' },
    ]);
  });

  test('applying the plan writes tags and associations, and a second run is a no-op', () => {
    const written = { tags: [] as string[], associations: [] as string[] };
    const store = {
      findOrCreateTag: (name: string) => { written.tags.push(name); return { id: name, name, color: '#10b981' }; },
      addTagToContact: (chatId: string, tagName: string) => { written.associations.push(`${chatId}:${tagName}`); return { id: tagName, name: tagName, color: '' }; },
    };
    const first = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }],
      tags: [],
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(applyLabelSync(store, first)).toEqual({ tagsCreated: 1, associationsAdded: 1, conflicts: [], associatedChatIds: ['a@s.whatsapp.net'] });
    expect(written).toEqual({ tags: ['VIP'], associations: ['a@s.whatsapp.net:VIP'] });

    // After the first pass the CRM has the tag and the association, so the next plan is empty.
    const second = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }],
      tags: tags(['VIP']),
      tagsByChat: new Map([['a@s.whatsapp.net', ['VIP']]]),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(applyLabelSync(store, second)).toEqual({ tagsCreated: 0, associationsAdded: 0, conflicts: [], associatedChatIds: [] });
    expect(written.associations).toHaveLength(1);
  });

  test('a dry run reports what would change and writes nothing', () => {
    const written: string[] = [];
    const store = {
      findOrCreateTag: (name: string) => { written.push(`tag:${name}`); return { id: name, name, color: '' }; },
      addTagToContact: (chatId: string, tagName: string) => { written.push(`assoc:${chatId}:${tagName}`); return { id: tagName, name: tagName, color: '' }; },
    };
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }],
      tags: [],
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(applyLabelSync(store, plan, { dryRun: true })).toMatchObject({ tagsCreated: 1, associationsAdded: 1 });
    expect(written).toEqual([]);
  });

  test('reads the transport label payload without trusting its shape', () => {
    expect(parseWhatsAppLabels([
      { id: 'L1', name: ' VIP ', color: '#fff' },
      { id: 'L2' },
      'nonsense',
      null,
      { name: 'no id' },
    ])).toEqual([{ id: 'L1', name: 'VIP', color: '#fff' }]);
    expect(parseWhatsAppLabels(null)).toEqual([]);
  });
});

describe('#502 planner defects found in review', () => {
  test('a duplicated membership is counted once, not once per report', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [
        { labelId: 'L1', chatId: 'a@s.whatsapp.net' },
        { labelId: 'L1', chatId: 'a@s.whatsapp.net' },
      ],
      tags: tags(['VIP']),
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(plan.associate).toHaveLength(1);
    expect(plan.conflicts).toEqual([]);
  });

  test('a label membership for a chat the CRM does not know is reported, never associated', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [
        { labelId: 'L1', chatId: 'known@s.whatsapp.net' },
        { labelId: 'L1', chatId: 'stranger@s.whatsapp.net' },
      ],
      tags: tags(['VIP']),
      tagsByChat: new Map(),
      knownChats: new Set(['known@s.whatsapp.net']),
    });
    expect(plan.associate.map((entry) => entry.chatId)).toEqual(['known@s.whatsapp.net']);
    expect(plan.conflicts).toEqual([{ code: 'unknown_contact', detail: 'stranger@s.whatsapp.net' }]);
  });

  test('two CRM tags that differ only in case make the name ambiguous, so nothing is associated', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }],
      tags: [
        { id: 't1', name: 'VIP', color: '#111' },
        { id: 't2', name: 'vip', color: '#222' },
      ],
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net']),
    });
    expect(plan.associate).toEqual([]);
    expect(plan.conflicts).toEqual([{ code: 'ambiguous_crm_tag', detail: 'VIP' }]);
  });

  test('a duplicated label name makes that name ambiguous: neither label is associated', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }, { id: 'L2', name: 'vip' }],
      memberships: [
        { labelId: 'L1', chatId: 'a@s.whatsapp.net' },
        { labelId: 'L2', chatId: 'b@s.whatsapp.net' },
      ],
      tags: tags(['VIP']),
      tagsByChat: new Map(),
      knownChats: new Set(['a@s.whatsapp.net', 'b@s.whatsapp.net']),
    });
    expect(plan.associate).toEqual([]);
    expect(plan.conflicts.map((conflict) => conflict.code)).toEqual(['duplicate_label_name']);
  });
});

function fakeSource(labels: { id: string; name: string }[], memberships: { labelId: string; chatId: string }[]) {
  return { readLabels: async () => labels, readMemberships: async () => memberships };
}

const crmTag = (name: string, index = 0) => ({ id: `t${index}`, name, color: '#10b981', createdAt: 0 });

function fakeStore(existingTags: string[] = [], tagsByChat: Record<string, string[]> = {}) {
  const written = { tags: [] as string[], associations: [] as string[] };
  const tag = crmTag;
  return {
    written,
    store: {
      listTags: () => existingTags.map((name, index) => tag(name, index)),
      getContactTags: (chatId: string) => (tagsByChat[chatId] ?? []).map((name, index) => tag(name, index)),
      findOrCreateTag: (name: string) => { written.tags.push(name); return tag(name); },
      addTagToContact: (chatId: string, tagName: string) => { written.associations.push(`${chatId}:${tagName}`); return tag(tagName); },
    },
  };
}

describe('#502 the reconciliation runner', () => {
  test('reconciles through the source, and a dry run writes nothing', async () => {
    const { written, store } = fakeStore();
    const source = fakeSource([{ id: 'L1', name: 'VIP' }], [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }]);
    const known = new Set(['a@s.whatsapp.net']);
    const dry = await reconcileLabels({ source, crmStore: store, knownChats: known }, { dryRun: true });
    expect(dry).toMatchObject({ tagsCreated: 1, associationsAdded: 1, dryRun: true, labelsRead: 1, membershipsRead: 1 });
    expect(written).toEqual({ tags: [], associations: [] });

    const applied = await reconcileLabels({ source, crmStore: store, knownChats: known });
    expect(applied).toMatchObject({ tagsCreated: 1, associationsAdded: 1, dryRun: false });
    expect(written).toEqual({ tags: ['VIP'], associations: ['a@s.whatsapp.net:VIP'] });
  });

  test('a membership for a chat outside the known set is reported, never written', async () => {
    const { written, store } = fakeStore();
    const source = fakeSource([{ id: 'L1', name: 'VIP' }], [{ labelId: 'L1', chatId: 'stranger@s.whatsapp.net' }]);
    const result = await reconcileLabels({ source, crmStore: store, knownChats: new Set(['a@s.whatsapp.net']) });
    expect(result.associationsAdded).toBe(0);
    expect(result.conflicts).toEqual([{ code: 'unknown_contact', detail: 'stranger@s.whatsapp.net' }]);
    expect(written.associations).toEqual([]);
  });

  test('refuses rather than reporting a clean pass when no label source is wired', async () => {
    const { store } = fakeStore();
    expect(reconcileLabels({ crmStore: store, knownChats: new Set() })).rejects.toThrow(/No WhatsApp label source/);
  });
});
