import { describe, expect, test } from 'bun:test';
import {
  BaileysLabelRegistry,
  labelColorHex,
  labelColorId,
  normalizeLabelAssociation,
  normalizeLabelEdit,
} from '../src/transport/label-events';

const CHAT = '201001234567@s.whatsapp.net';

describe('#502 Baileys label event normalization', () => {
  test('shapes a labels.edit payload into a normalized edit', () => {
    expect(normalizeLabelEdit({ id: '7', name: 'VIP', color: 3, deleted: false })).toEqual({
      kind: 'label_edit',
      label: { id: '7', name: 'VIP', colorId: 3, deleted: false },
    });
  });

  test('a deleted label edit keeps the deleted flag and may carry no name', () => {
    expect(normalizeLabelEdit({ id: '7', name: '', color: 0, deleted: true })).toEqual({
      kind: 'label_edit',
      label: { id: '7', name: '', colorId: 0, deleted: true },
    });
  });

  test('drops malformed edits instead of trusting the payload', () => {
    expect(normalizeLabelEdit(null)).toBeNull();
    expect(normalizeLabelEdit({ name: 'VIP' })).toBeNull();
    expect(normalizeLabelEdit({ id: '7' })).toBeNull();
    expect(normalizeLabelEdit({ id: 'x'.repeat(500), name: 'VIP' })).toBeNull();
  });

  test('an out-of-range color is dropped, not clamped into a lie', () => {
    const event = normalizeLabelEdit({ id: '7', name: 'VIP', color: 99, deleted: false });
    expect(event?.kind).toBe('label_edit');
    if (event?.kind === 'label_edit') expect(event.label.colorId).toBeUndefined();
  });

  test('shapes a chat association add/remove', () => {
    expect(normalizeLabelAssociation({
      type: 'add',
      association: { type: 'label_jid', chatId: CHAT, labelId: '7' },
    })).toEqual({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    expect(normalizeLabelAssociation({
      type: 'remove',
      association: { type: 'label_jid', chatId: CHAT, labelId: '7' },
    })).toEqual({ kind: 'association', chatId: CHAT, labelId: '7', change: 'remove' });
  });

  test('message associations are out of scope and dropped quietly', () => {
    expect(normalizeLabelAssociation({
      type: 'add',
      association: { type: 'label_message', chatId: CHAT, messageId: 'm1', labelId: '7' },
    })).toBeNull();
  });

  test('drops malformed associations', () => {
    expect(normalizeLabelAssociation(null)).toBeNull();
    expect(normalizeLabelAssociation({ type: 'add', association: { type: 'label_jid', labelId: '7' } })).toBeNull();
    expect(normalizeLabelAssociation({ type: 'sideways', association: { type: 'label_jid', chatId: CHAT, labelId: '7' } })).toBeNull();
  });
});

describe('#502 label color mapping', () => {
  test('every Baileys color id maps to a hex color and back', () => {
    for (let id = 0; id < 20; id += 1) {
      const hex = labelColorHex(id);
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
      expect(labelColorId(hex ?? '')).toBe(id);
    }
  });

  test('unknown colors map to undefined rather than a guess', () => {
    expect(labelColorHex(20)).toBeUndefined();
    expect(labelColorHex(-1)).toBeUndefined();
    expect(labelColorId('not-a-color')).toBeUndefined();
    expect(labelColorId('#zzzzzz')).toBeUndefined();
  });
});

describe('#502 Baileys label registry', () => {
  test('starts unhydrated and reports no labels as known truth', () => {
    const registry = new BaileysLabelRegistry();
    expect(registry.hydrated).toBe(false);
    expect(registry.readLabels()).toEqual([]);
    registry.markHydrated();
    expect(registry.hydrated).toBe(true);
  });

  test('tracks label creation, rename, and deletion with change descriptors', () => {
    const registry = new BaileysLabelRegistry();
    const created = registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 3, deleted: false } });
    expect(created).toEqual({ type: 'label_created', label: { id: '7', name: 'VIP', color: labelColorHex(3) } });
    const renamed = registry.apply({ kind: 'label_edit', label: { id: '7', name: 'Gold', colorId: 3, deleted: false } });
    expect(renamed).toEqual({ type: 'label_renamed', label: { id: '7', name: 'Gold', color: labelColorHex(3) }, previousName: 'VIP' });
    const deleted = registry.apply({ kind: 'label_edit', label: { id: '7', name: 'Gold', deleted: true } });
    expect(deleted?.type).toBe('label_deleted');
    expect(registry.readLabels()).toEqual([]);
  });

  test('an identical re-emission is a no-op (echo of our own write)', () => {
    const registry = new BaileysLabelRegistry();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 3, deleted: false } });
    expect(registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 3, deleted: false } })).toBeNull();
  });

  test('association churn: add, duplicate add, remove, remove-again', () => {
    const registry = new BaileysLabelRegistry();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    expect(registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' }))
      .toEqual({ type: 'association_added', chatId: CHAT, labelId: '7' });
    expect(registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' })).toBeNull();
    expect(registry.readMemberships()).toEqual([{ labelId: '7', chatId: CHAT }]);
    expect(registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'remove' }))
      .toEqual({ type: 'association_removed', chatId: CHAT, labelId: '7' });
    expect(registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'remove' })).toBeNull();
    expect(registry.readMemberships()).toEqual([]);
  });

  test('deleting a label drops its memberships', () => {
    const registry = new BaileysLabelRegistry();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: false } });
    registry.apply({ kind: 'association', chatId: CHAT, labelId: '7', change: 'add' });
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', deleted: true } });
    expect(registry.readMemberships()).toEqual([]);
    expect(registry.snapshot().labels).toEqual([]);
  });

  test('memberships for an unseen label are kept so the planner can report them', () => {
    const registry = new BaileysLabelRegistry();
    registry.apply({ kind: 'association', chatId: CHAT, labelId: 'ghost', change: 'add' });
    expect(registry.readMemberships()).toEqual([{ labelId: 'ghost', chatId: CHAT }]);
  });

  test('a recolor reports label_updated without a rename', () => {
    const registry = new BaileysLabelRegistry();
    registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 1, deleted: false } });
    const change = registry.apply({ kind: 'label_edit', label: { id: '7', name: 'VIP', colorId: 5, deleted: false } });
    expect(change).toEqual({ type: 'label_recolored', label: { id: '7', name: 'VIP', color: labelColorHex(5) } });
  });
});
