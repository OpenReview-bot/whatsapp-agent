export function parseFounderSections(input: string): Array<[string, string]> {
  const sections: Array<[string, string]> = [];
  const prefix = "<!-- ";
  const suffix = " -->";
  let cursor = 0;
  let currentKey: string | null = null;
  let contentStart = 0;

  while (cursor < input.length) {
    const start = input.indexOf(prefix, cursor);
    if (start === -1) break;
    const end = input.indexOf(suffix, start + prefix.length);
    if (end === -1) break;
    const candidate = input.slice(start + prefix.length, end);
    const isSectionKey =
      candidate.length > 0 && /^[a-z0-9]+$/.test(candidate);
    if (isSectionKey) {
      if (currentKey !== null) {
        sections.push([currentKey, input.slice(contentStart, start).trim()]);
      }
      currentKey = candidate;
      contentStart = end + suffix.length;
    }
    cursor = end + suffix.length;
  }

  if (currentKey !== null) {
    sections.push([currentKey, input.slice(contentStart).trim()]);
  }
  return sections;
}
