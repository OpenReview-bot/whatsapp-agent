import { MemoryStore } from './domain/memory-store';
import { resolveDataDir } from './domain/data-dir';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { dataFilePath } from './persistence/sqlite/data-files';
import {
  eraseContact,
  exportContact,
  scrubLearningMirror,
} from './persistence/data-subject/data-subject';
import { applyPhoneBackfill } from './crm/contact-backfill';
import {
  applyContactMerge,
  ContactMergeError,
  findDuplicateGroups,
  planContactMerge,
} from './crm/contact-merge';
import { AttributionStore } from './attribution/store';
import { resolveLearningMirror } from './persistence/learning-mirror-config';
import { AuditChain } from './security/audit-chain';

/** The contact export, delete and dedupe CLI commands (bun run cli contact ...). */

export function total(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export const CONTACT_USAGE = 'Usage: bun run cli contact export <phone> [--out <file>] | contact delete <phone> --yes | contact duplicates | contact merge <sourceChatId> <survivorChatId> [--yes] | contact backfill [--apply --yes] [--batch N]';

/** #414: dedupe tooling — list possible duplicates, preview/apply a merge, or backfill canonical chat ids. */
export function contactDedupe(options: string[]): boolean {
  const [action] = options;
  if (action !== 'duplicates' && action !== 'merge' && action !== 'backfill') return false;
  const memory = new MemoryStore({ dataDir: resolveDataDir() });
  const crm = memory.getCrmStore();
  try {
    if (action === 'duplicates') {
      const groups = findDuplicateGroups(memory);
      console.log(JSON.stringify({ groups }, null, 2));
      console.log(`${groups.length} possible-duplicate group(s). Preview a merge with: bun run cli contact merge <sourceChatId> <survivorChatId>`);
      return true;
    }
    if (action === 'backfill') {
      const apply = options.includes('--apply');
      if (apply && !options.includes('--yes')) {
        console.log('Backfill apply rewrites legacy chat ids to canonical form. Run it again with --apply --yes, or without --apply for a dry-run report.');
        process.exitCode = 1;
        return true;
      }
      const batchFlag = options.indexOf('--batch');
      const batchSize = batchFlag >= 0 ? Number(options[batchFlag + 1]) : undefined;
      if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
        console.log(CONTACT_USAGE);
        process.exitCode = 1;
        return true;
      }
      let cursor: string | undefined;
      let renamed = 0;
      let phoneFieldsFixed = 0;
      let report = applyPhoneBackfill(memory, crm, { dryRun: !apply, batchSize, cursor, actor: 'cli' });
      renamed += report.renamed;
      phoneFieldsFixed += report.phoneFieldsFixed;
      for (let guard = 0; !report.done && guard < 10000; guard += 1) {
        if (!apply) break;
        cursor = report.nextCursor;
        report = applyPhoneBackfill(memory, crm, { dryRun: false, batchSize, cursor, actor: 'cli' });
        renamed += report.renamed;
        phoneFieldsFixed += report.phoneFieldsFixed;
      }
      console.log(JSON.stringify({ ...report, renamed, phoneFieldsFixed }, null, 2));
      console.log(apply
        ? `Backfill applied: ${renamed} chat id(s) canonicalized, ${phoneFieldsFixed} phone field(s) fixed, ${report.collisions.length} collision(s) left for deliberate merges.`
        : `Dry run: ${report.renamable.length} rename(s) and ${report.phoneFieldFixes.length} phone fix(es) pending, ${report.collisions.length} collision(s) need deliberate merges.`);
      return true;
    }
    const [, sourceChatId, survivorChatId] = options;
    if (!sourceChatId || !survivorChatId) {
      console.log(CONTACT_USAGE);
      process.exitCode = 1;
      return true;
    }
    // #463: attribution carries across the merge for every brand that
    // recorded touches; the CLI has no single runtime brand, so it previews
    // and carries per brand from the attribution store when one exists.
    const attributionPath = dataFilePath('attribution', resolveDataDir());
    const attribution = attributionPath !== ':memory:' && existsSync(attributionPath)
      ? new AttributionStore({ dbPath: attributionPath }) : undefined;
    try {
      if (!options.includes('--yes')) {
        const plan = planContactMerge(memory, crm, { sourceChatId, survivorChatId });
        const attributionPreviews = attribution
          ? attribution.listBrandIds().map((brandId) => Object.assign(
            { brandId }, attribution.previewAttributionCarry(brandId, sourceChatId, survivorChatId)
          ))
          : undefined;
        console.log(JSON.stringify({ dryRun: true, ...plan, ...(attributionPreviews ? { attributionPreviews } : {}) }, null, 2));
        console.log('Dry run only. Apply with: bun run cli contact merge <sourceChatId> <survivorChatId> --yes');
        return true;
      }
      const keyFlag = options.indexOf('--idempotency-key');
      const result = applyContactMerge(memory, crm, {
        sourceChatId,
        survivorChatId,
        acknowledgeAmbiguous: options.includes('--acknowledge-ambiguous'),
        idempotencyKey: keyFlag >= 0 ? options[keyFlag + 1] : undefined,
        actor: 'cli',
      });
      // A repeat merge carries again: the carry selects rows by source chat id,
      // so finished brands are no-ops and a carry that failed last time completes.
      const attributionCarries = attribution
        ? attribution.listBrandIds().map((brandId) => Object.assign(
          { brandId }, attribution.carryAttributionOnMerge(brandId, sourceChatId, survivorChatId)
        ))
        : undefined;
      console.log(JSON.stringify({ ...result, ...(attributionCarries ? { attributionCarries } : {}) }, null, 2));
      console.log(result.alreadyMerged
        ? `Already merged (audit ${result.audit.id}); nothing changed.`
        : `Merged ${sourceChatId} into ${survivorChatId} (audit ${result.audit.id}).`);
      return true;
    } finally {
      attribution?.close();
    }
  } catch (error) {
    if (error instanceof ContactMergeError) {
      console.error(`contact ${action} refused (${error.code}): ${error.message}`);
    } else {
      console.error(`contact ${action} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = 1;
    return true;
  } finally {
    memory.close();
  }
}

/** #249: one contact's data, exported to a private JSON file or erased with an audit row. */
/** The first word after the action that is neither a flag nor the value of --out. */
export function contactPhone(options: string[]): string | undefined {
  return options.slice(1).find((word, index, rest) => !word.startsWith('--') && rest[index - 1] !== '--out');
}

const realPath = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

/** #1060: true when `target` would land in the data directory, following symlinks on the existing parent. */
export function insideDataDir(target: string, dataDir: string): boolean {
  const within = relative(realPath(dataDir), join(realPath(dirname(target)), basename(target)));
  return within === '' || (!within.startsWith('..') && !isAbsolute(within));
}

/** #930: a contact export or erasure leaves a row in the audit chain beside the data. */
function recordContactAudit(dataDir: string, write: (chain: AuditChain) => void): void {
  const chain = new AuditChain({ dbPath: dataFilePath('auditChain', dataDir) });
  try {
    write(chain);
  } finally {
    chain.close();
  }
}

export async function contact(options: string[]) {
  if (contactDedupe(options)) return;
  const [action] = options;
  const phone = contactPhone(options);
  if (!phone || (action !== 'export' && action !== 'delete')) {
    console.log(CONTACT_USAGE);
    process.exitCode = 1;
    return;
  }
  const dataDir = resolveDataDir();
  if (action === 'export') {
    const outFlag = options.indexOf('--out');
    const out = outFlag >= 0 ? options[outFlag + 1] : undefined;
    if (outFlag >= 0 && (!out || out.startsWith('--'))) {
      console.log(CONTACT_USAGE);
      process.exitCode = 1;
      return;
    }
    const target = resolve(out ?? `contact-export-${Date.now()}.json`);
    if (insideDataDir(target, dataDir)) {
      console.log('Write the export outside the data directory, so a backup or restore never carries it.');
      process.exitCode = 1;
      return;
    }
    const result = exportContact({ dataDir, phone });
    recordContactAudit(dataDir, (chain) => chain.recordRead({ actor: 'cli', action: 'contact.export', entity: 'contact', entityId: phone }));
    // 'wx' refuses an existing file; the export holds the contact's messages, so it is private.
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const rows = Object.values(result.tables).reduce((sum, tables) => sum + Object.values(tables).reduce((n, list) => n + list.length, 0), 0);
    console.log(`Exported ${rows} rows about ${result.contact.phone} to ${target}`);
    if (result.unclassified.length > 0) console.log(`Not checked (unknown tables): ${result.unclassified.join(', ')}`);
    return;
  }
  if (!options.includes('--yes')) {
    console.log(`This deletes every message, draft and record about ${phone} and cannot be undone. Run it again with --yes.`);
    process.exitCode = 1;
    return;
  }
  const result = eraseContact({ dataDir, phone });
  recordContactAudit(dataDir, (chain) => chain.recordChange({ actor: 'cli', action: 'contact.erase', entity: 'contact', entityId: phone }, { erased: false }, { erased: true }));
  console.log(`Deleted ${plural(total(result.removed), 'row')}. Took the text and number out of ${plural(total(result.wiped), 'sent message')}.`);
  console.log(
    `Removed ${plural(result.sessionFiles, 'session key file')}, edited ${plural(result.notebooks, 'notebook')}, cleared ${plural(total(result.cleared), 'shared record')}, kept ${plural(total(result.kept), 'opt-out')}.`
  );
  console.log(`Audit: erasure of contact ${result.contactHash.slice(0, 16)}... recorded.`);
  if (result.unclassified.length > 0) console.log(`Not checked (unknown tables): ${result.unclassified.join(', ')}`);
  const mirror = resolveLearningMirror();
  if (mirror.mode === 'mirror' && mirror.databaseUrl) {
    const { PostgresLearningStore } = await import('./persistence/postgres/learning-store');
    const brandId = process.env.AGENT_AUTOPILOT_BRAND_ID ?? 'default';
    const edited = await scrubLearningMirror(new PostgresLearningStore({ databaseUrl: mirror.databaseUrl }), [brandId], result.keys);
    console.log(`Edited ${plural(edited, 'notebook')} in the Postgres learning mirror.`);
  }
}
