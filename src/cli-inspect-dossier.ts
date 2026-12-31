/**
 * #1060: `inspect dossier --chat <id> | --phone <number>`, what the agent knows about one contact,
 * read from the private copy of the main database like `chats` and `messages`, so it is safe while
 * the agent runs. Phone numbers are masked unless `--show-phones` is passed, only active facts and
 * commitments are shown (stale and retracted ones are counted), and every read leaves an audit row.
 */
import type { ContactDossier, DossierFactRecord } from './domain/dossier-types';
import { normalizePhoneToChatId } from './crm/phone';
import { CLI_EXIT, cliError, emitCliResult } from './cli-output';
import { maskChatId, maskPhoneName, wantsPhones } from './cli-phone-mask';
import { emit, withInspection } from './cli-read-commands';

export const DOSSIER_USAGE = 'Usage: bun run cli inspect dossier --chat <chatId> | --phone <number> [--show-phones]';

export interface DossierProjection {
  chatId: string;
  name: string;
  phone?: string;
  stage: string;
  facts: string[];
  commitments: string[];
  /** Records kept for audit but no longer asserted: stale, retracted or superseded. */
  inactive: { facts: number; commitments: number };
  preferredTone?: string;
  notes?: string;
  updatedAt: string;
}

const inactiveCount = (records: readonly DossierFactRecord[] | undefined) =>
  (records ?? []).filter((record) => record.status !== 'active').length;

export function projectDossier(dossier: ContactDossier, showPhones = false): DossierProjection {
  return {
    chatId: showPhones ? dossier.chatId : maskChatId(dossier.chatId),
    name: showPhones ? dossier.name : maskPhoneName(dossier.name),
    ...(dossier.phone ? { phone: showPhones ? dossier.phone : maskChatId(dossier.phone) } : {}),
    stage: dossier.stage,
    facts: [...dossier.facts],
    commitments: [...dossier.commitments],
    inactive: { facts: inactiveCount(dossier.factRecords), commitments: inactiveCount(dossier.commitmentRecords) },
    ...(dossier.preferredTone ? { preferredTone: dossier.preferredTone } : {}),
    ...(dossier.notes ? { notes: dossier.notes } : {}),
    updatedAt: new Date(dossier.updatedAt).toISOString(),
  };
}

const bulletList = (items: readonly string[]) => (items.length > 0 ? items.map((item) => `  - ${item}`) : ['  (none)']);

export function formatDossier(view: DossierProjection): string[] {
  return [
    `${view.name}  ${view.chatId}${view.phone ? `  ${view.phone}` : ''}`,
    `Stage: ${view.stage}${view.preferredTone ? `, tone ${view.preferredTone}` : ''}, updated ${view.updatedAt}`,
    'Facts:', ...bulletList(view.facts),
    'Commitments:', ...bulletList(view.commitments),
    ...(view.inactive.facts + view.inactive.commitments > 0
      ? [`Not shown: ${view.inactive.facts} inactive facts, ${view.inactive.commitments} inactive commitments`]
      : []),
    ...(view.notes ? [`Notes: ${view.notes}`] : []),
  ];
}

/** The chat id the flags name, or undefined when they are missing or malformed. */
export function dossierTarget(args: readonly string[]): string | undefined {
  const value = (flag: string) => {
    const index = args.indexOf(flag);
    const next = index === -1 ? undefined : args[index + 1];
    return next && !next.startsWith('--') ? next : undefined;
  };
  const chat = value('--chat');
  const phone = value('--phone');
  if ((chat === undefined) === (phone === undefined)) return undefined;
  return chat ?? normalizePhoneToChatId(phone ?? '')?.chatId;
}

export function inspectDossierCommand(args: string[], jsonMode: boolean): void {
  const chatId = dossierTarget(args);
  if (!chatId) {
    console.error(DOSSIER_USAGE);
    process.exitCode = CLI_EXIT.invalidInput;
    return;
  }
  withInspection('inspect', 'dossier', jsonMode, ({ memory }) => {
    const dossier = memory.getDossier(chatId);
    if (!dossier) {
      const message = 'No dossier for that contact.';
      if (jsonMode) emitCliResult(cliError('inspect', 'not_found', message), (line) => console.log(line));
      else console.error(message);
      process.exitCode = CLI_EXIT.invalidInput;
      return;
    }
    const view = projectDossier(dossier, wantsPhones(args));
    emit('inspect', jsonMode, { dossier: view }, formatDossier(view));
  });
}
