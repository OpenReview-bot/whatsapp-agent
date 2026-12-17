import { describe, expect, test } from 'bun:test';
import { applyLabelSync, parseWhatsAppLabels, planLabelSync, type CrmTagLike } from '../src/crm/label-sync';

const tags = (names: string[]): CrmTagLike[] =>
  names.map((name, index) => ({ id: `tag-${index}`, name, color: '#10b981' }));

describe('#502 label to tag reconciliation', () => {
  test('creates a tag for a label the CRM does not have, and links rather than duplicates on a name collision', () => {
    const plan = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }, { id: 'L2', name: 'wholesale', color: '#ff0000' }],
      memberships: [],
      tags: tags(['vip']),
      tagsByChat: new Map(),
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
    });
    expect(plan.conflicts).toEqual([{ code: 'duplicate_label_name', detail: 'vip' }]);
    // The second label's memberships still feed the one tag, under the tag's own spelling.
    expect(plan.associate).toEqual([{ tagName: 'VIP', chatId: 'a@s.whatsapp.net', labelId: 'L2' }]);
  });

  test('reports an unusable label and a membership for a label it never saw', () => {
    const plan = planLabelSync({
      labels: [{ id: '', name: 'Broken' }, { id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L9', chatId: 'a@s.whatsapp.net' }],
      tags: [],
      tagsByChat: new Map(),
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
    });
    expect(applyLabelSync(store, first)).toEqual({ tagsCreated: 1, associationsAdded: 1, conflicts: [] });
    expect(written).toEqual({ tags: ['VIP'], associations: ['a@s.whatsapp.net:VIP'] });

    // After the first pass the CRM has the tag and the association, so the next plan is empty.
    const second = planLabelSync({
      labels: [{ id: 'L1', name: 'VIP' }],
      memberships: [{ labelId: 'L1', chatId: 'a@s.whatsapp.net' }],
      tags: tags(['VIP']),
      tagsByChat: new Map([['a@s.whatsapp.net', ['VIP']]]),
    });
    expect(applyLabelSync(store, second)).toEqual({ tagsCreated: 0, associationsAdded: 0, conflicts: [] });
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
