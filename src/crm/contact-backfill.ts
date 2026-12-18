/**
 * Phone-normalization backfill for existing contacts (#414): finds dossiers
 * and chats stored under legacy variant chat ids (trunk-`0`, `00`-prefixed,
 * `@c.us`, device-suffixed) and renames them onto the canonical chat id,
 * moving every contact-keyed record with the store's merge machinery.
 *
 * Safety policy:
 * - Dry-run by default; applying is an explicit operator action.
 * - A variant whose canonical id is already occupied is a collision: it is
 *   reported (and shows up in the duplicates list) for a deliberate merge,
 *   never auto-merged destructively.
 * - Idempotent and resumable: work is processed in sorted batches behind a
 *   cursor (the last processed chat id); a re-run after completion renames
 *   nothing. Each rename is one store transaction.
 * - Non-phone identifiers (groups, LIDs, broadcast, newsletters) and
 *   unparseable ids are reported and left exactly as they are.
 */

import type { MemoryStore } from '../domain/memory-store';
import type { ContactDossier } from '../domain/types';
import type { CrmStore } from './crm-store';
import { canonicalizePhoneDigits, type PhoneNormalizeOptions } from './phone';

export interface BackfillScan {
  totalScanned: number;
  alreadyCanonical: number;
  skippedNonPhone: number;
  renamable: Array<{ from: string; to: string; canonicalDigits: string }>;
  phoneFieldFixes: Array<{ chatId: string; fromPhone?: string; toPhone: string }>;
  collisions: Array<{ chatId: string; canonicalChatId: string; existingChatId: string }>;
  invalid: Array<{ chatId: string; reason: string }>;
  phoneMismatches: Array<{ chatId: string; chatIdDigits: string; phoneDigits: string }>;
}

export interface BackfillReport extends BackfillScan {
  dryRun: boolean;
  renamed: number;
  phoneFieldsFixed: number;
  processed: number;
  nextCursor?: string;
  done: boolean;
}

function collectChatIds(memoryStore: MemoryStore): { ids: string[]; dossiers: Map<string, ContactDossier> } {
  const dossiers = new Map(memoryStore.listAllDossiers().map((d) => [d.chatId, d]));
  const ids = new Set<string>(dossiers.keys());
  for (const chat of memoryStore.listChats()) ids.add(chat.id);
  return { ids: [...ids].toSorted((a, b) => a.localeCompare(b)), dossiers };
}

/** Classify every stored contact/chat id against the canonical form. Writes nothing. */
export function scanPhoneBackfill(memoryStore: MemoryStore, options?: PhoneNormalizeOptions): BackfillScan {
  const { ids, dossiers } = collectChatIds(memoryStore);
  const occupied = new Set(ids);
  const scan: BackfillScan = {
    totalScanned: ids.length,
    alreadyCanonical: 0,
    skippedNonPhone: 0,
    renamable: [],
    phoneFieldFixes: [],
    collisions: [],
    invalid: [],
    phoneMismatches: [],
  };

  for (const chatId of ids) {
    const dossier = dossiers.get(chatId);
    const chatIdDigits = canonicalizePhoneDigits(chatId, options);
    if (!chatIdDigits) {
      if (/@(g\.us|lid|broadcast|newsletter)$/.test(chatId) || chatId === 'status@broadcast') {
        scan.skippedNonPhone += 1;
      } else {
        scan.invalid.push({ chatId, reason: 'chat id is not a plausible phone JID' });
      }
      continue;
    }
    const canonicalChatId = `${chatIdDigits}@s.whatsapp.net`;
    const phoneDigits = dossier?.phone ? canonicalizePhoneDigits(dossier.phone, options) : null;
    if (phoneDigits && phoneDigits !== chatIdDigits) {
      scan.phoneMismatches.push({ chatId, chatIdDigits, phoneDigits });
    }
    if (chatId === canonicalChatId) {
      if (dossier && dossier.phone !== `+${chatIdDigits}`) {
        scan.phoneFieldFixes.push({ chatId, fromPhone: dossier.phone, toPhone: `+${chatIdDigits}` });
      } else {
        scan.alreadyCanonical += 1;
      }
      continue;
    }
    if (occupied.has(canonicalChatId)) {
      scan.collisions.push({ chatId, canonicalChatId, existingChatId: canonicalChatId });
    } else {
      scan.renamable.push({ from: chatId, to: canonicalChatId, canonicalDigits: chatIdDigits });
      occupied.add(canonicalChatId);
    }
  }
  return scan;
}

/**
 * Run one backfill batch. Candidates (renames + phone-field fixes) are
 * processed in sorted chat-id order after `cursor`; `done` is true when the
 * batch reached the end. Collisions/invalid/mismatches are always reported
 * in full and never written.
 */
export function applyPhoneBackfill(
  memoryStore: MemoryStore,
  crmStore: CrmStore,
  input: { dryRun?: boolean; batchSize?: number; cursor?: string; actor?: string } = {},
  options?: PhoneNormalizeOptions,
): BackfillReport {
  const dryRun = input.dryRun ?? true;
  const batchSize = Math.min(Math.max(1, Math.trunc(input.batchSize ?? 50)), 500);
  const scan = scanPhoneBackfill(memoryStore, options);

  const candidates: Array<{ chatId: string; kind: 'rename' | 'phone' }> = [
    ...scan.renamable.map((r) => ({ chatId: r.from, kind: 'rename' as const })),
    ...scan.phoneFieldFixes.map((f) => ({ chatId: f.chatId, kind: 'phone' as const })),
  ].toSorted((a, b) => a.chatId.localeCompare(b.chatId));
  const cursor = input.cursor;
  const pending = cursor ? candidates.filter((c) => c.chatId > cursor) : candidates;
  const batch = pending.slice(0, batchSize);
  const done = pending.length <= batchSize;
  const nextCursor = done ? undefined : batch[batch.length - 1]?.chatId;

  let renamed = 0;
  let phoneFieldsFixed = 0;
  if (!dryRun) {
    for (const candidate of batch) {
      if (candidate.kind === 'phone') {
        const dossier = memoryStore.getDossier(candidate.chatId);
        const digits = canonicalizePhoneDigits(candidate.chatId, options);
        if (dossier && digits) {
          memoryStore.saveDossier({ ...dossier, phone: `+${digits}`, updatedAt: Date.now() });
          phoneFieldsFixed += 1;
        }
        continue;
      }
      const rename = scan.renamable.find((r) => r.from === candidate.chatId);
      if (!rename) continue;
      const existing = memoryStore.getDossier(rename.from);
      const chat = memoryStore.getChat(rename.from);
      const dossier: ContactDossier = existing
        ? { ...existing, chatId: rename.to, phone: `+${rename.canonicalDigits}`, updatedAt: Date.now() }
        : {
            chatId: rename.to,
            name: chat?.name ?? rename.canonicalDigits,
            phone: `+${rename.canonicalDigits}`,
            stage: 'lead',
            facts: [],
            commitments: [],
            updatedAt: Date.now(),
          };
      const moved = memoryStore.mergeContact(rename.from, rename.to, dossier);
      if (!moved) continue;
      renamed += 1;
      crmStore.recordContactMerge({
        survivorChatId: rename.to,
        sourceChatId: rename.from,
        canonicalDigits: rename.canonicalDigits,
        actor: input.actor?.trim() || 'backfill',
        fieldDecisions: ['backfill rename: variant chat id canonicalized (no field conflicts)'],
        counts: { ...moved },
        sourceSnapshot: { dossier: existing ? { ...existing } : null, backfill: true },
      });
    }
  }

  return {
    ...scan,
    dryRun,
    renamed,
    phoneFieldsFixed,
    processed: batch.length,
    nextCursor,
    done,
  };
}
