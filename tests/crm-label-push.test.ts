import { describe, expect, test } from 'bun:test';
import { applyLabelPush, planLabelPush, type LabelWriter } from '../src/crm/label-push';
import type { LabelLink } from '../src/crm/crm-store';

const CHAT_A = '201001111111@s.whatsapp.net';
const CHAT_B = '201002222222@s.whatsapp.net';

const tags = [
  { id: 'tag-vip', name: 'VIP', color: '#f472b6' },
  { id: 'tag-wholesale', name: 'Wholesale', color: '#38bdf8' },
];

function recordingWriter(failOn?: string) {
  const calls: string[] = [];
  const writer: LabelWriter = {
    upsertLabel: async (label) => {
      calls.push(`upsert:${label.id}:${label.name}:${label.deleted ? 'deleted' : 'live'}`);
      if (failOn === label.id) throw new Error('socket gone');
    },
    addChatLabel: async (chatId, labelId) => { calls.push(`add:${chatId}:${labelId}`); },
    removeChatLabel: async (chatId, labelId) => { calls.push(`remove:${chatId}:${labelId}`); },
  };
  return { writer, calls };
}

describe('#502 CRM to label push planner', () => {
  test('creates a label for a tag the phone does not have, keyed by the tag id', () => {
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map(),
      labels: [],
      memberships: [],
      links: [],
      knownChats: new Set(),
    });
    expect(plan.createLabels.map((entry) => `${entry.labelId}:${entry.name}`)).toEqual([
      'tag-vip:VIP',
      'tag-wholesale:Wholesale',
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  test('links a phone-created label by name instead of creating a duplicate', () => {
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [{ id: '7', name: 'vip' }],
      memberships: [],
      links: [],
      knownChats: new Set([CHAT_A]),
    });
    expect(plan.createLabels.map((entry) => entry.name)).toEqual(['Wholesale']);
    expect(plan.associate).toEqual([{ chatId: CHAT_A, labelId: '7', tagId: 'tag-vip' }]);
    expect(plan.linkUpserts).toContainEqual({ labelId: '7', tagId: 'tag-vip', labelName: 'vip', tagName: 'VIP' });
  });

  test('CRM wins on rename: a linked label follows the tag name', () => {
    const links: LabelLink[] = [{ labelId: '7', tagId: 'tag-vip', labelName: 'VIP', tagName: 'VIP', updatedAt: 1 }];
    const plan = planLabelPush({
      tags: [{ id: 'tag-vip', name: 'Gold', color: '#facc15' }],
      tagsByChat: new Map(),
      labels: [{ id: '7', name: 'VIP' }],
      memberships: [],
      links,
      knownChats: new Set(),
    });
    expect(plan.renameLabels).toEqual([{ labelId: '7', tagId: 'tag-vip', from: 'VIP', to: 'Gold' }]);
    expect(plan.conflicts).toEqual([]);
  });

  test('both sides renamed since the link snapshot: CRM wins and the divergence is reported', () => {
    const links: LabelLink[] = [{ labelId: '7', tagId: 'tag-vip', labelName: 'VIP', tagName: 'VIP', updatedAt: 1 }];
    const plan = planLabelPush({
      tags: [{ id: 'tag-vip', name: 'Gold', color: '#facc15' }],
      tagsByChat: new Map(),
      labels: [{ id: '7', name: 'Premium' }],
      memberships: [],
      links,
      knownChats: new Set(),
    });
    expect(plan.renameLabels).toEqual([{ labelId: '7', tagId: 'tag-vip', from: 'Premium', to: 'Gold' }]);
    expect(plan.conflicts).toEqual([{ code: 'rename_conflict_crm_wins', detail: 'VIP' }]);
  });

  test('only the phone renamed: push stays out of the way (pull adopts the rename)', () => {
    const links: LabelLink[] = [{ labelId: '7', tagId: 'tag-vip', labelName: 'VIP', tagName: 'VIP', updatedAt: 1 }];
    const plan = planLabelPush({
      tags: [{ id: 'tag-vip', name: 'VIP', color: '#f472b6' }],
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [{ id: '7', name: 'Premium' }],
      memberships: [{ labelId: '7', chatId: CHAT_A }],
      links,
      knownChats: new Set([CHAT_A]),
    });
    expect(plan.renameLabels).toEqual([]);
    expect(plan.createLabels).toEqual([]);
    expect(plan.associate).toEqual([]);
    expect(plan.alreadyAssociated).toBe(1);
  });

  test('association is a union: push adds what the phone lacks and never removes', () => {
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP', 'Wholesale']], [CHAT_B, []]]),
      labels: [{ id: '7', name: 'VIP' }, { id: '8', name: 'Wholesale' }],
      memberships: [{ labelId: '7', chatId: CHAT_B }],
      links: [],
      knownChats: new Set([CHAT_A, CHAT_B]),
    });
    expect(plan.associate.map((entry) => `${entry.chatId}:${entry.labelId}`)).toEqual([
      `${CHAT_A}:7`,
      `${CHAT_A}:8`,
    ]);
    expect(JSON.stringify(plan)).not.toContain('remove');
  });

  test('duplicate label names are reported and neither label is written to', () => {
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [{ id: '7', name: 'VIP' }, { id: '9', name: 'vip' }],
      memberships: [],
      links: [],
      knownChats: new Set([CHAT_A]),
    });
    expect(plan.conflicts).toContainEqual({ code: 'duplicate_label_name', detail: 'vip' });
    expect(plan.associate).toEqual([]);
    expect(plan.createLabels.map((entry) => entry.name)).toEqual(['Wholesale']);
  });

  test('a tag association for an unknown chat is reported, not written', () => {
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([['ghost@s.whatsapp.net', ['VIP']]]),
      labels: [{ id: '7', name: 'VIP' }],
      memberships: [],
      links: [],
      knownChats: new Set(),
    });
    expect(plan.conflicts).toContainEqual({ code: 'unknown_contact', detail: 'ghost@s.whatsapp.net' });
    expect(plan.associate).toEqual([]);
  });
});

describe('#502 label push applier', () => {
  test('applies creates, renames, and associations; a second plan is empty', async () => {
    const { writer, calls } = recordingWriter();
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [{ id: '7', name: 'VIP' }],
      memberships: [],
      links: [{ labelId: '7', tagId: 'tag-vip', labelName: 'VIP', tagName: 'VIP', updatedAt: 1 }],
      knownChats: new Set([CHAT_A]),
    });
    const result = await applyLabelPush(writer, plan);
    expect(result).toMatchObject({ labelsCreated: 1, labelsRenamed: 0, associationsAdded: 1, failures: [] });
    expect(calls).toContain('upsert:tag-wholesale:Wholesale:live');
    expect(calls).toContain(`add:${CHAT_A}:7`);

    const second = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [{ id: '7', name: 'VIP' }, { id: 'tag-wholesale', name: 'Wholesale' }],
      memberships: [{ labelId: '7', chatId: CHAT_A }],
      links: [
        { labelId: '7', tagId: 'tag-vip', labelName: 'VIP', tagName: 'VIP', updatedAt: 2 },
        { labelId: 'tag-wholesale', tagId: 'tag-wholesale', labelName: 'Wholesale', tagName: 'Wholesale', updatedAt: 2 },
      ],
      knownChats: new Set([CHAT_A]),
    });
    expect(second.createLabels).toEqual([]);
    expect(second.renameLabels).toEqual([]);
    expect(second.associate).toEqual([]);
  });

  test('a dry run reports counts and writes nothing', async () => {
    const { writer, calls } = recordingWriter();
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP']]]),
      labels: [],
      memberships: [],
      links: [],
      knownChats: new Set([CHAT_A]),
    });
    const result = await applyLabelPush(writer, plan, { dryRun: true });
    expect(result).toMatchObject({ labelsCreated: 2, associationsAdded: 1, failures: [] });
    expect(calls).toEqual([]);
  });

  test('one failed write does not abort the rest, and the failure is reported', async () => {
    const { writer, calls } = recordingWriter('tag-vip');
    const plan = planLabelPush({
      tags,
      tagsByChat: new Map([[CHAT_A, ['VIP', 'Wholesale']]]),
      labels: [],
      memberships: [],
      links: [],
      knownChats: new Set([CHAT_A]),
    });
    const result = await applyLabelPush(writer, plan);
    expect(result.labelsCreated).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ op: 'create_label', labelId: 'tag-vip' });
    // The association for the failed label is skipped; the other still lands.
    expect(calls).toContain(`add:${CHAT_A}:tag-wholesale`);
    expect(calls).not.toContain(`add:${CHAT_A}:tag-vip`);
  });
});
