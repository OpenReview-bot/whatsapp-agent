/**
 * #249: the learning notebook (`learning/notebook.md`, and its copy in `learning_states`) keeps a
 * thread line and a profile block per chat inside one brand-wide document. These helpers take one
 * contact's lines out and leave the rest as the notebook writer would.
 */

const THREADS_HEADING = '## [Active Thread Semantics & Context]';
const PROFILES_HEADING = '## [Customer Profiles & Ephemeral Facts]';
const NO_THREADS = '_No active thread semantics recorded yet._';
const NO_PROFILES = '_No customer profiles recorded yet._';

type Section = 'threads' | 'profiles' | 'other';

function sectionOf(line: string, current: Section): Section {
  if (!line.startsWith('## [')) return current;
  if (line.startsWith(THREADS_HEADING)) return 'threads';
  if (line.startsWith(PROFILES_HEADING)) return 'profiles';
  return 'other';
}

function threadKey(line: string): string | undefined {
  return /^-\s*\[([^\]]+)\]/.exec(line.trim())?.[1];
}

function profileKey(line: string): string | undefined {
  return /^###\s+(\S+)/.exec(line.trim())?.[1];
}

export interface NotebookScrub {
  /** The notebook without the contact's lines. */
  readonly text: string;
  /** The lines taken out, in order. */
  readonly removed: readonly string[];
}

/** Takes out every thread line and profile block whose chat id is one of the contact's keys. */
export function scrubNotebook(text: string, keys: ReadonlySet<string>): NotebookScrub {
  const kept: string[] = [];
  const removed: string[] = [];
  let section: Section = 'other';
  // Inside an entry being removed: a profile block, or a thread summary that runs over several lines.
  let inRemoved = false;
  for (const line of text.split('\n')) {
    section = sectionOf(line, section);
    const thread = section === 'threads' ? threadKey(line) : undefined;
    const profile = section === 'profiles' ? profileKey(line) : undefined;
    const startsEntry = line.startsWith('## [') || thread !== undefined || profile !== undefined || (section === 'threads' && line.trim() === '');
    if (startsEntry) inRemoved = (thread !== undefined && keys.has(thread)) || (profile !== undefined && keys.has(profile));
    if (inRemoved) {
      removed.push(line);
      continue;
    }
    kept.push(line);
  }
  if (removed.length === 0) return { text, removed };
  return { text: withPlaceholders(kept).join('\n'), removed };
}

/** A section left with no entries gets the line the notebook writer puts in an empty one. */
function withPlaceholders(lines: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    out.push(line);
    const placeholder = line.startsWith(THREADS_HEADING) ? NO_THREADS : line.startsWith(PROFILES_HEADING) ? NO_PROFILES : undefined;
    if (!placeholder) continue;
    const rest = lines.slice(index + 1);
    const end = rest.findIndex((next) => next.startsWith('## ['));
    const body = end === -1 ? rest : rest.slice(0, end);
    if (!body.some((next) => next.trim() !== '')) out.push(placeholder);
  }
  return out;
}
