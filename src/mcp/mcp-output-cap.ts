import { isRecord } from './records';

/** Smallest cap that still fits the truncation marker plus some content. */
export const MIN_TOOL_OUTPUT_MAX_BYTES = 1_024;
export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 65_536;

// --- Tool output cap (#222) -------------------------------------------
// External tool output flows into model context; an unbounded payload
// is a context-exhaustion and injection surface. The cap applies to
// the serialized content. Text blocks truncate at a UTF-8-safe
// boundary; non-text blocks (base64 media) are omitted whole, never
// partially emitted; a marker block states what was cut.

export function serializedBytes(value: unknown): number {
  const serialized = JSON.stringify(value) ?? '';
  return Buffer.byteLength(serialized);
}

export function truncateTextToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  let decoded = new TextDecoder().decode(encoded.subarray(0, maxBytes));
  // A mid-codepoint cut decodes with a replacement char; drop trailing
  // chars until the re-encoded size fits (bounded, a few iterations).
  while (decoded.length > 0 && Buffer.byteLength(decoded) > maxBytes) {
    decoded = decoded.slice(0, -1);
  }
  return decoded;
}

export interface CappedContent {
  content: unknown;
  truncated: boolean;
  outputBytes: number;
}

export function capToolContent(content: unknown, maxBytes: number): CappedContent {
  const outputBytes = serializedBytes(content);
  if (outputBytes <= maxBytes) return { content, truncated: false, outputBytes };

  const marker = (shownBytes: number, omittedBlocks: number) => ({
    type: 'text',
    text: `[MCP tool output truncated: showing ${shownBytes} of ${outputBytes} bytes; ${omittedBlocks} content block(s) omitted]`
  });
  const markerReserve = serializedBytes(marker(outputBytes, 999)) + 2;
  const budget = Math.max(2, maxBytes - markerReserve);

  const blocks: unknown[] = Array.isArray(content) ? content : [{ type: 'text', text: JSON.stringify(content) ?? '' }];
  const capped: unknown[] = [];
  let usedBytes = 2;
  let omittedBlocks = 0;
  for (const block of blocks) {
    const blockBytes = serializedBytes(block) + 1;
    if (usedBytes + blockBytes <= budget) {
      capped.push(block);
      usedBytes += blockBytes;
      continue;
    }
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      const overhead = serializedBytes({ ...block, text: '' }) + 1;
      const textBudget = budget - usedBytes - overhead;
      if (textBudget > 0) {
        const truncatedBlock = { ...block, text: truncateTextToBytes(block.text, textBudget) };
        capped.push(truncatedBlock);
        usedBytes += serializedBytes(truncatedBlock) + 1;
        continue;
      }
    }
    omittedBlocks += 1;
  }

  capped.push(marker(usedBytes, omittedBlocks));
  while (serializedBytes(capped) > maxBytes && capped.length > 1) {
    const lastTextIndex = capped.findLastIndex(
      (b, i) => i < capped.length - 1 && isRecord(b) && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0
    );
    if (lastTextIndex === -1) {
      capped.splice(capped.length - 2, 1);
      omittedBlocks += 1;
      capped[capped.length - 1] = marker(usedBytes, omittedBlocks);
      continue;
    }
    const block = capped[lastTextIndex];
    if (!isRecord(block) || typeof block.text !== 'string') continue;
    const excess = serializedBytes(capped) - maxBytes;
    const shrunk = truncateTextToBytes(block.text, Math.max(0, Buffer.byteLength(block.text) - excess - 8));
    capped[lastTextIndex] = { ...block, text: shrunk };
  }
  return { content: capped, truncated: true, outputBytes };
}

/** The capped result minus `content`, which the call result already carries at the top level. */
export function withoutContent(rawResult: unknown): unknown {
  if (!isRecord(rawResult)) return rawResult;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawResult)) if (key !== 'content') rest[key] = value;
  return rest;
}

/** Result keys the agent reads; everything else (`_meta`, extension fields) is optional. */
const RESULT_CORE_KEYS = new Set(['content', 'structuredContent', 'isError']);

export function capToolResult(rawResult: unknown, maxBytes: number): { content: unknown; rawResult: unknown; truncated: boolean; outputBytes: number } {
  const rawContent = isRecord(rawResult) ? (rawResult.content ?? rawResult) : rawResult;
  const capped = capToolContent(rawContent, maxBytes);
  if (!isRecord(rawResult)) {
    return { content: capped.content, rawResult: capped.truncated ? capped.content : rawResult, truncated: capped.truncated, outputBytes: capped.outputBytes };
  }
  const outputBytes = serializedBytes(rawResult);
  let truncated = capped.truncated;
  let content = capped.content;
  let nextRaw: Record<string, unknown> = { ...rawResult, content };
  if (rawResult.structuredContent !== undefined && serializedBytes(rawResult.structuredContent) > maxBytes) {
    nextRaw.structuredContent = {
      truncated: true,
      note: 'structuredContent exceeded the MCP tool output cap and was omitted',
      outputBytes: serializedBytes(rawResult.structuredContent)
    };
    truncated = true;
  }
  if (serializedBytes(nextRaw) > maxBytes) {
    const dropped = Object.keys(nextRaw).filter((key) => !RESULT_CORE_KEYS.has(key));
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(nextRaw)) if (RESULT_CORE_KEYS.has(key)) kept[key] = value;
    if (dropped.length > 0) {
      kept['_meta'] = { truncated: true, note: 'result metadata exceeded the MCP tool output cap and was omitted' };
    }
    const alreadyNoted = isRecord(kept.structuredContent) && kept.structuredContent.truncated === true;
    if (serializedBytes(kept) > maxBytes && kept.structuredContent !== undefined && !alreadyNoted) {
      kept.structuredContent = { truncated: true, note: 'structuredContent was omitted to fit the MCP tool output cap' };
    }
    const envelopeBytes = serializedBytes({ ...kept, content: [] });
    if (serializedBytes(kept) > maxBytes) {
      content = capToolContent(rawContent, Math.max(MIN_TOOL_OUTPUT_MAX_BYTES / 2, maxBytes - envelopeBytes)).content;
      kept.content = content;
    }
    nextRaw = kept;
    truncated = true;
  }
  return { content, rawResult: nextRaw, truncated, outputBytes: truncated ? Math.max(outputBytes, capped.outputBytes) : capped.outputBytes };
}
