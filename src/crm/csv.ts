import type { ContactDossier, ContactStage } from '../domain/types';
import { configuredCallingCode, normalizePhone } from './phone-normalization';

const VALID_STAGES: readonly ContactStage[] = [
  'lead',
  'qualified',
  'negotiation',
  'customer',
  'vip',
  'archived',
];

function escapeCsvCell(raw: string): string {
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function exportContactsToCsv(
  contacts: readonly ContactDossier[],
  tagsByChatId: ReadonlyMap<string, readonly string[]> = new Map(),
): string {
  const header = ['chat_id', 'name', 'phone', 'stage', 'tags', 'preferred_tone', 'notes'];
  const lines = [header.join(',')];
  for (const c of contacts) {
    const tags = (tagsByChatId.get(c.chatId) ?? []).join(';');
    const row = [
      c.chatId,
      c.name,
      c.phone ?? '',
      c.stage,
      tags,
      c.preferredTone ?? '',
      c.notes ?? '',
    ].map((cell) => escapeCsvCell(cell));
    lines.push(row.join(','));
  }
  return lines.join('\n');
}

export interface ImportedContactRow {
  chatId: string;
  name: string;
  phone?: string;
  stage: ContactStage;
  tags: string[];
  notes?: string;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export function normalizePhoneToChatId(phoneOrJid: string): { chatId: string; phone?: string } | null {
  // #414: one definition of "the same number", shared with contact matching. A trunk-0 number gets
  // the deployment's calling code and a `00` prefix is dropped, so an imported contact is reachable.
  const normalized = normalizePhone(phoneOrJid, { defaultCallingCode: configuredCallingCode() });
  if (!normalized) return null;
  return { chatId: normalized.chatId, phone: normalized.phone || undefined };
}

export function parseContactsCsv(csvText: string): { rows: ImportedContactRow[]; skipped: number } {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return { rows: [], skipped: 0 };

  const firstLine = lines[0] ?? '';
  const firstCells = parseCsvLine(firstLine).map((c) => c.toLowerCase());
  const hasHeader = firstCells.some((c) => ['phone', 'name', 'chat_id', 'stage', 'tags'].includes(c));
  const dataLines = hasHeader ? lines.slice(1) : lines;

  const colIdx = {
    chatId: firstCells.indexOf('chat_id'),
    name: firstCells.indexOf('name'),
    phone: firstCells.indexOf('phone'),
    stage: firstCells.indexOf('stage'),
    tags: firstCells.indexOf('tags'),
    notes: firstCells.indexOf('notes'),
  };

  const rows: ImportedContactRow[] = [];
  let skipped = 0;

  for (const line of dataLines.slice(0, 1000)) {
    const cells = parseCsvLine(line);
    const rawChatOrPhone = (hasHeader
      ? (colIdx.chatId >= 0 ? cells[colIdx.chatId] : '') || (colIdx.phone >= 0 ? cells[colIdx.phone] : '')
      : cells[0]) ?? '';

    const normalized = normalizePhoneToChatId(rawChatOrPhone);
    if (!normalized) {
      skipped += 1;
      continue;
    }

    const rawName = (hasHeader ? (colIdx.name >= 0 ? cells[colIdx.name] : '') : cells[1]) ?? '';
    const rawStage = (hasHeader ? (colIdx.stage >= 0 ? cells[colIdx.stage] : '') : cells[2]) ?? '';
    const rawTags = (hasHeader ? (colIdx.tags >= 0 ? cells[colIdx.tags] : '') : cells[3]) ?? '';
    const rawNotes = (hasHeader ? (colIdx.notes >= 0 ? cells[colIdx.notes] : '') : '') ?? '';

    const stage = VALID_STAGES.find((s) => s === rawStage.toLowerCase()) ?? 'lead';
    const tags = rawTags
      ? rawTags.split(/[;|]/).map((t) => t.trim()).filter(Boolean)
      : [];

    rows.push({
      chatId: normalized.chatId,
      name: rawName || normalized.phone || normalized.chatId,
      phone: normalized.phone,
      stage,
      tags,
      notes: rawNotes || undefined,
    });
  }

  return { rows, skipped };
}
