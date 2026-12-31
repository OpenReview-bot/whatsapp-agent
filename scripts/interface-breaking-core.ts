/**
 * #1061 slice 3: entries a change removes from the generated interface listings.
 *
 * A removed CLI command, HTTP route or MCP tool can break a script, an integration or an agent
 * that relied on it, so a pull request should say so. Lines are compared by their surface key:
 * an HTTP route is its method and path, so moving a handler to another file is no change.
 * Comment and blank lines are ignored.
 */

export interface RemovedEntries {
  file: string;
  removed: string[];
}

const entryKey = (file: string, line: string) =>
  file === 'http-routes.txt' ? line.split(/\s+/).slice(0, 2).join(' ') : line.trim();

function entries(file: string, text: string | undefined): Set<string> {
  const keys = new Set<string>();
  for (const line of (text ?? '').split('\n')) {
    if (line.trim() && !line.startsWith('#')) keys.add(entryKey(file, line));
  }
  return keys;
}

/** Per listing file, the entries in `base` that `head` no longer has, sorted. */
export function removedEntries(
  base: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string | undefined>,
): RemovedEntries[] {
  const result: RemovedEntries[] = [];
  for (const [file, baseText] of [...base].toSorted(([a], [b]) => a.localeCompare(b))) {
    const kept = entries(file, head.get(file));
    const removed = [...entries(file, baseText)].filter((key) => !kept.has(key)).toSorted();
    if (removed.length) result.push({ file, removed });
  }
  return result;
}

/** A short Markdown report, for the terminal and the CI job summary. */
export function renderRemoved(report: readonly RemovedEntries[], baseRef: string): string {
  if (!report.length) return `No interface entries removed against \`${baseRef}\`.\n`;
  const lines = [`### Interface entries removed against \`${baseRef}\``, ''];
  for (const { file, removed } of report) {
    lines.push(`**${file}** (${removed.length})`, '', ...removed.map((entry) => `- \`${entry}\``), '');
  }
  lines.push('A removed or renamed entry can break callers. Say in the pull request why it is safe or how callers move.', '');
  return lines.join('\n');
}
