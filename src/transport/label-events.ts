import { isRecord } from '../domain/sqlite-values';
import type { LabelMembership, WhatsAppLabel } from '../crm/label-sync';

/**
 * #502: normalization of Baileys label events (`labels.edit`,
 * `labels.association`) and the in-memory registry they feed.
 *
 * Baileys 7 has no "fetch labels" call: labels and their chat memberships
 * arrive as app-state sync actions, emitted on the socket event bus during
 * the initial sync and on every later change. The registry is therefore the
 * production label source — it only ever reports what the transport actually
 * told it, and it stays `hydrated: false` until the socket has connected
 * once, so a reconciliation pass never mistakes "not synced yet" for
 * "the phone has no labels".
 *
 * Malformed payloads normalize to null (fail closed): a bad label event can
 * never crash the socket loop or write a tag. Message-level label
 * associations are out of scope for CRM tags and are dropped quietly.
 */

export interface NormalizedLabelEdit {
  kind: 'label_edit';
  label: { id: string; name: string; colorId?: number; deleted: boolean };
}

export interface NormalizedLabelAssociation {
  kind: 'association';
  chatId: string;
  labelId: string;
  change: 'add' | 'remove';
}

export type NormalizedLabelEvent = NormalizedLabelEdit | NormalizedLabelAssociation;

/** Label ids and names are provider strings; anything longer is not a label. */
export const MAX_LABEL_ID_LENGTH = 128;
export const MAX_LABEL_NAME_LENGTH = 256;
const MAX_CHAT_ID_LENGTH = 128;
/** Defensive bounds: a runaway app-state replay cannot grow these without limit. */
export const MAX_REGISTRY_LABELS = 500;
export const MAX_REGISTRY_MEMBERSHIPS = 20_000;

function boundedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function colorIdOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 20 ? value : undefined;
}

/** Shapes one raw `labels.edit` payload, or null when it cannot be trusted. */
export function normalizeLabelEdit(raw: unknown): NormalizedLabelEdit | null {
  if (!isRecord(raw)) return null;
  const id = boundedText(raw.id, MAX_LABEL_ID_LENGTH);
  if (!id) return null;
  const deleted = raw.deleted === true;
  const rawName = typeof raw.name === 'string' ? raw.name : undefined;
  if (rawName === undefined || rawName.length > MAX_LABEL_NAME_LENGTH) return null;
  const name = rawName.trim();
  // A live label without a name is unusable; a deletion may legitimately omit it.
  if (!name && !deleted) return null;
  const colorId = colorIdOf(raw.color);
  return {
    kind: 'label_edit',
    label: { id, name, ...(colorId !== undefined ? { colorId } : {}), deleted },
  };
}

/** Shapes one raw `labels.association` payload; message associations return null. */
export function normalizeLabelAssociation(raw: unknown): NormalizedLabelAssociation | null {
  if (!isRecord(raw)) return null;
  const change = raw.type === 'add' ? 'add' : raw.type === 'remove' ? 'remove' : undefined;
  if (!change || !isRecord(raw.association)) return null;
  // LabelAssociationType.Chat serializes as 'label_jid'; message labels stay out of the CRM.
  if (raw.association.type !== 'label_jid') return null;
  const chatId = boundedText(raw.association.chatId, MAX_CHAT_ID_LENGTH);
  const labelId = boundedText(raw.association.labelId, MAX_LABEL_ID_LENGTH);
  if (!chatId || !labelId) return null;
  return { kind: 'association', chatId, labelId, change };
}

// WhatsApp's 20 label colors (Baileys LabelColor 0-19), as hex for CRM tags.
const LABEL_COLOR_HEX: readonly string[] = [
  '#f19cbb', '#f9a8d4', '#f472b6', '#fb7185', '#f87171',
  '#fb923c', '#fbbf24', '#facc15', '#a3e635', '#4ade80',
  '#34d399', '#2dd4bf', '#22d3ee', '#38bdf8', '#60a5fa',
  '#818cf8', '#a78bfa', '#c084fc', '#e879f9', '#94a3b8',
];

export function labelColorHex(colorId: number): string | undefined {
  return Number.isInteger(colorId) && colorId >= 0 && colorId < LABEL_COLOR_HEX.length
    ? LABEL_COLOR_HEX[colorId]
    : undefined;
}

function rgbOf(hex: string): [number, number, number] | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) return undefined;
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** Nearest WhatsApp label color for a CRM hex color; undefined when unparsable. */
export function labelColorId(hex: string): number | undefined {
  const rgb = rgbOf(hex);
  if (!rgb) return undefined;
  let best: number | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [index, candidate] of LABEL_COLOR_HEX.entries()) {
    const other = rgbOf(candidate);
    if (!other) continue;
    const distance = (rgb[0] - other[0]) ** 2 + (rgb[1] - other[1]) ** 2 + (rgb[2] - other[2]) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

export type LabelRegistryChange =
  | { type: 'label_created'; label: WhatsAppLabel }
  | { type: 'label_renamed'; label: WhatsAppLabel; previousName: string }
  | { type: 'label_recolored'; label: WhatsAppLabel }
  | { type: 'label_deleted'; labelId: string; previousName: string }
  | { type: 'association_added'; chatId: string; labelId: string }
  | { type: 'association_removed'; chatId: string; labelId: string };

interface RegistryLabel {
  id: string;
  name: string;
  colorId?: number;
}

function toWhatsAppLabel(label: RegistryLabel): WhatsAppLabel {
  const color = label.colorId !== undefined ? labelColorHex(label.colorId) : undefined;
  return { id: label.id, name: label.name, ...(color ? { color } : {}) };
}

/**
 * The event-fed label store behind the production `LabelSource`. `apply`
 * returns what actually changed (null for an echo or a duplicate), so the
 * sync service can react incrementally and stay idempotent when our own
 * writes echo back through app-state sync.
 */
export class BaileysLabelRegistry {
  private readonly labels = new Map<string, RegistryLabel>();
  private readonly memberships = new Set<string>();
  private hydratedFlag = false;
  /** Memberships dropped at the defensive bound, for honest status reporting. */
  droppedMemberships = 0;

  get hydrated(): boolean {
    return this.hydratedFlag;
  }

  /** Called when the socket reaches `connected`: app-state sync has run. */
  markHydrated(): void {
    this.hydratedFlag = true;
  }

  apply(event: NormalizedLabelEvent): LabelRegistryChange | null {
    return event.kind === 'label_edit' ? this.applyEdit(event) : this.applyAssociation(event);
  }

  private applyEdit(event: NormalizedLabelEdit): LabelRegistryChange | null {
    const { id, name, colorId, deleted } = event.label;
    const existing = this.labels.get(id);
    if (deleted) {
      if (!existing) return null;
      this.labels.delete(id);
      const doomed: string[] = [];
      for (const pair of this.memberships) {
        if (pair.startsWith(`${id}\u0000`)) doomed.push(pair);
      }
      for (const pair of doomed) this.memberships.delete(pair);
      return { type: 'label_deleted', labelId: id, previousName: existing.name };
    }
    if (!existing) {
      if (this.labels.size >= MAX_REGISTRY_LABELS) return null;
      const created: RegistryLabel = { id, name, ...(colorId !== undefined ? { colorId } : {}) };
      this.labels.set(id, created);
      return { type: 'label_created', label: toWhatsAppLabel(created) };
    }
    // An edit without a color leaves the color unchanged (our own writes
    // echo back colorless when only the name was pushed).
    const effectiveColorId = colorId ?? existing.colorId;
    if (existing.name === name && existing.colorId === effectiveColorId) return null;
    const previousName = existing.name;
    const renamed = previousName !== name;
    existing.name = name;
    existing.colorId = effectiveColorId;
    const label = toWhatsAppLabel(existing);
    return renamed
      ? { type: 'label_renamed', label, previousName }
      : { type: 'label_recolored', label };
  }

  private applyAssociation(event: NormalizedLabelAssociation): LabelRegistryChange | null {
    const pair = `${event.labelId}\u0000${event.chatId}`;
    if (event.change === 'add') {
      if (this.memberships.has(pair)) return null;
      if (this.memberships.size >= MAX_REGISTRY_MEMBERSHIPS) {
        this.droppedMemberships += 1;
        return null;
      }
      this.memberships.add(pair);
      return { type: 'association_added', chatId: event.chatId, labelId: event.labelId };
    }
    if (!this.memberships.delete(pair)) return null;
    return { type: 'association_removed', chatId: event.chatId, labelId: event.labelId };
  }

  readLabels(): WhatsAppLabel[] {
    return [...this.labels.values()].map(toWhatsAppLabel);
  }

  readMemberships(): LabelMembership[] {
    return [...this.memberships].map((pair) => {
      const [labelId = '', chatId = ''] = pair.split('\u0000');
      return { labelId, chatId };
    });
  }

  labelById(labelId: string): WhatsAppLabel | undefined {
    const label = this.labels.get(labelId);
    return label ? toWhatsAppLabel(label) : undefined;
  }

  memberCount(labelId: string): number {
    let count = 0;
    for (const pair of this.memberships) {
      if (pair.startsWith(`${labelId}\u0000`)) count += 1;
    }
    return count;
  }

  snapshot(): { hydrated: boolean; labels: WhatsAppLabel[]; memberships: number; droppedMemberships: number } {
    return {
      hydrated: this.hydratedFlag,
      labels: this.readLabels(),
      memberships: this.memberships.size,
      droppedMemberships: this.droppedMemberships,
    };
  }
}
