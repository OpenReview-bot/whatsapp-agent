export type SimulatedEdit =
  | { readonly kind: 'ok'; readonly projectedText: string }
  | { readonly kind: 'unmatched' }
  | { readonly kind: 'ignore' };

interface ReplacementSpec {
  readonly target: string;
  readonly replacement: string;
  readonly replaceAll: boolean;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value));
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function findNonOverlappingRanges(source: string, target: string, replaceAll: boolean): Array<{ start: number; end: number }> {
  if (!target) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= source.length - target.length) {
    const idx = source.indexOf(target, cursor);
    if (idx === -1) break;
    ranges.push({ start: idx, end: idx + target.length });
    if (!replaceAll) break;
    cursor = idx + target.length;
  }
  return ranges;
}

function applyReplacementBatch(source: string, batch: readonly ReplacementSpec[]): SimulatedEdit {
  const replacements: Array<{ start: number; end: number; replacement: string }> = [];
  for (const item of batch) {
    if (!item.target) continue;
    const matches = findNonOverlappingRanges(source, item.target, item.replaceAll);
    if (matches.length === 0) return { kind: 'unmatched' };
    for (const match of matches) replacements.push({ ...match, replacement: item.replacement });
  }
  if (replacements.length === 0) return { kind: 'unmatched' };
  const sorted = replacements.toSorted((a, b) => b.start - a.start);
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const cur = sorted[i];
    const prev = sorted[i + 1];
    if (cur && prev && cur.start < prev.end) return { kind: 'unmatched' };
  }
  let result = source;
  for (const r of sorted) result = result.slice(0, r.start) + r.replacement + result.slice(r.end);
  return { kind: 'ok', projectedText: result };
}

function applyWindowedReplace(source: string, target: string, replacement: string, startLine?: number, endLine?: number): SimulatedEdit {
  if (typeof startLine !== 'number' || typeof endLine !== 'number' || startLine < 1 || endLine < startLine) {
    return applyReplacementBatch(source, [{ target, replacement, replaceAll: false }]);
  }
  const lines = source.split('\n');
  const sliceStart = Math.max(0, startLine - 1);
  const sliceEnd = Math.min(lines.length, endLine);
  const prefix = sliceStart > 0 ? lines.slice(0, sliceStart).join('\n') + '\n' : '';
  const windowText = lines.slice(sliceStart, sliceEnd).join('\n');
  const suffix = sliceEnd < lines.length ? '\n' + lines.slice(sliceEnd).join('\n') : '';
  const inner = applyReplacementBatch(windowText, [{ target, replacement, replaceAll: false }]);
  if (inner.kind !== 'ok') return inner;
  return { kind: 'ok', projectedText: prefix + inner.projectedText + suffix };
}

function simulateWriteTools(bare: string, args: Record<string, unknown>, existingText: string | null): SimulatedEdit | undefined {
  if (bare === 'write_file') {
    const content = asString(args.Content);
    if (content === undefined) return { kind: 'ignore' };
    return { kind: 'ok', projectedText: args.Append === true && existingText !== null ? existingText + content : content };
  }
  if (bare === 'write_to_file') {
    const content = asString(args.CodeContent) ?? asString(args.Content);
    return content === undefined ? { kind: 'ignore' } : { kind: 'ok', projectedText: content };
  }
  if (bare === 'Write' || bare === 'WriteFile') {
    const content = asString(args.content);
    return content === undefined ? { kind: 'ignore' } : { kind: 'ok', projectedText: content };
  }
  return undefined;
}

function simulateAntigravityEdits(bare: string, args: Record<string, unknown>, existingText: string): SimulatedEdit | undefined {
  if (bare === 'edit_file') {
    if (Array.isArray(args.Edits)) {
      const batch: ReplacementSpec[] = [];
      for (const entry of args.Edits) {
        const rec = asRecord(entry);
        const target = rec ? asString(rec.Target) : undefined;
        const replacement = rec ? asString(rec.Replacement) : undefined;
        if (target === undefined || replacement === undefined) return { kind: 'unmatched' };
        batch.push({ target, replacement, replaceAll: true });
      }
      return applyReplacementBatch(existingText, batch);
    }
    const target = asString(args.Target);
    const replacement = asString(args.Replacement);
    if (target === undefined || replacement === undefined) return { kind: 'ignore' };
    return applyReplacementBatch(existingText, [{ target, replacement, replaceAll: true }]);
  }
  if (bare === 'replace_file_content') {
    const target = asString(args.TargetContent);
    const replacement = asString(args.ReplacementContent);
    if (target === undefined || replacement === undefined) return { kind: 'ignore' };
    return applyWindowedReplace(existingText, target, replacement, asNumber(args.StartLine), asNumber(args.EndLine));
  }
  if (bare === 'multi_replace_file_content') {
    if (!Array.isArray(args.ReplacementChunks)) return { kind: 'unmatched' };
    let working = existingText;
    for (const chunk of args.ReplacementChunks) {
      const rec = asRecord(chunk);
      const target = rec ? asString(rec.TargetContent) : undefined;
      const replacement = rec ? asString(rec.ReplacementContent) : undefined;
      if (target === undefined || replacement === undefined) return { kind: 'unmatched' };
      const step = applyWindowedReplace(working, target, replacement, asNumber(rec?.StartLine), asNumber(rec?.EndLine));
      if (step.kind !== 'ok') return step;
      working = step.projectedText;
    }
    return { kind: 'ok', projectedText: working };
  }
  return undefined;
}

function applySequentialEdits(existingText: string, entries: readonly unknown[], oldKey: string, newKey: string): SimulatedEdit {
  let working = existingText;
  for (const entry of entries) {
    const rec = asRecord(entry);
    const target = rec ? asString(rec[oldKey]) : undefined;
    const replacement = rec ? asString(rec[newKey]) : undefined;
    if (target === undefined || replacement === undefined) return { kind: 'unmatched' };
    const step = applyReplacementBatch(working, [{ target, replacement, replaceAll: rec?.replace_all === true }]);
    if (step.kind !== 'ok') return step;
    working = step.projectedText;
  }
  return { kind: 'ok', projectedText: working };
}

function simulateClaudeKimiEdits(bare: string, args: Record<string, unknown>, existingText: string): SimulatedEdit | undefined {
  if (bare === 'Edit') {
    const target = asString(args.old_string);
    const replacement = asString(args.new_string);
    if (target === undefined || replacement === undefined) return { kind: 'ignore' };
    return applyReplacementBatch(existingText, [{ target, replacement, replaceAll: args.replace_all === true }]);
  }
  if (bare === 'MultiEdit') {
    if (!Array.isArray(args.edits)) return { kind: 'unmatched' };
    return applySequentialEdits(existingText, args.edits, 'old_string', 'new_string');
  }
  if (bare === 'StrReplaceFile') {
    const rawEdits = Array.isArray(args.edit) ? args.edit : args.edit ? [args.edit] : [];
    if (rawEdits.length === 0) return { kind: 'ignore' };
    return applySequentialEdits(existingText, rawEdits, 'old', 'new');
  }
  return undefined;
}

export function simulateToolEdit(toolName: string, args: Record<string, unknown>, existingText: string | null): SimulatedEdit {
  const bare = toolName.includes(':') ? (toolName.split(':').pop() ?? toolName) : toolName;
  const writeResult = simulateWriteTools(bare, args, existingText);
  if (writeResult !== undefined) return writeResult;
  const isEditTool = bare === 'edit_file' || bare === 'replace_file_content' || bare === 'multi_replace_file_content' ||
    bare === 'Edit' || bare === 'MultiEdit' || bare === 'StrReplaceFile';
  if (!isEditTool) return { kind: 'ignore' };
  if (existingText === null) return { kind: 'unmatched' };
  return simulateAntigravityEdits(bare, args, existingText) ?? simulateClaudeKimiEdits(bare, args, existingText) ?? { kind: 'ignore' };
}
