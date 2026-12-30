/**
 * #978: how a knowledge source is cut into chunks, chosen by the owner at upload.
 *
 * A price table and a return policy do not survive the same cut. Today every non-CSV source is
 * sliced at 1000 characters and every CSV line becomes its own chunk, so a row of prices loses
 * the header that says which column is which size, and a policy loses the condition its exception
 * belongs to.
 *
 * Each template here is a pure function of the source text: no model call, no database, no clock.
 * `prose` is exactly the cut that shipped before templates existed, so a source uploaded without a
 * template is chunked the way it always was.
 */

export type ChunkTemplate = 'prose' | 'price_table' | 'return_policy' | 'qa_pairs' | 'product_sheet';

export const CHUNK_TEMPLATES: readonly ChunkTemplate[] = ['prose', 'price_table', 'return_policy', 'qa_pairs', 'product_sheet'];

export function isChunkTemplate(value: unknown): value is ChunkTemplate {
  return typeof value === 'string' && (CHUNK_TEMPLATES as readonly string[]).includes(value);
}

export interface SourceChunk {
  text: string;
  /** Where in the source this came from, stable enough to cite: `row:3`, `qa:2`, `clause:4`. */
  location: string;
}

export interface ChunkInput {
  content: string;
  /** The source type the ingest call declared; `csv` is cut by rows, everything else by template. */
  type: 'text' | 'faq' | 'csv';
  template: ChunkTemplate;
}

/** The cut that shipped before templates: CSV rows, otherwise 1000-character slices. */
function proseChunks(input: ChunkInput): SourceChunk[] {
  const pieces = input.type === 'csv'
    ? input.content.split(/\r?\n/).filter(Boolean).slice(0, 5000)
    : input.content.match(/[\s\S]{1,1000}/g) ?? [];
  return pieces.map((text, index) => ({
    text,
    location: `${input.type === 'csv' ? 'row' : 'section'}:${String(index + 1)}`,
  }));
}

/** Splits a line into cells, accepting a comma, a semicolon or a pipe as the separator. */
function cells(line: string): string[] {
  const separator = line.includes('|') ? '|' : line.includes(';') ? ';' : ',';
  return line.split(separator).map((cell) => cell.trim());
}

/**
 * A table keeps its header: every row becomes one chunk that carries the column labels with the
 * values, so a size or a tier can never be read against the wrong column.
 */
function priceTableChunks(input: ChunkInput): SourceChunk[] {
  const rows = input.content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length === 0) return [];
  const [header, ...body] = rows;
  if (!header || body.length === 0) return proseChunks(input);
  const labels = cells(header);
  return body.map((row, index) => {
    const values = cells(row);
    const labelled = values
      .map((value, column) => {
        const label = labels[column];
        return label && label.length > 0 ? `${label}: ${value}` : value;
      })
      .filter((pair) => pair.length > 0);
    return { text: labelled.join(' · ') || row, location: `row:${String(index + 1)}` };
  });
}

/** Question and answer blocks stay whole: the answer is never separated from its question. */
function qaPairChunks(input: ChunkInput): SourceChunk[] {
  const blocks = input.content.split(/\r?\n\s*\r?\n/).map((block) => block.trim()).filter(Boolean);
  const pairs = blocks.length > 1 ? blocks : splitOnQuestionMarkers(input.content);
  return pairs.map((text, index) => ({ text, location: `qa:${String(index + 1)}` }));
}

function splitOnQuestionMarkers(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    const startsQuestion = /^\s*(?:Q(?:uestion)?\s*[:.)-]|\?|\d+[.)]\s)/i.test(line);
    if (startsQuestion && current.length > 0) {
      blocks.push(current.join('\n').trim());
      current = [];
    }
    if (line.trim().length > 0) current.push(line);
  }
  if (current.length > 0) blocks.push(current.join('\n').trim());
  return blocks.filter(Boolean);
}

/**
 * A policy keeps each condition with the exception under it: a numbered or bulleted clause is one
 * chunk, and the nearest heading above it travels with it.
 */
function returnPolicyChunks(input: ChunkInput): SourceChunk[] {
  const lines = input.content.split(/\r?\n/);
  const clauses: Array<{ heading: string; body: string[] }> = [];
  let heading = '';
  let current: string[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const isClause = /^(?:\d+[.)]|[-*•])\s+/.test(trimmed);
    const isHeading = !isClause && (trimmed.endsWith(':') || /^[A-Zا-ي][^.]{0,60}$/.test(trimmed));
    if (isClause) {
      current = [trimmed];
      clauses.push({ heading, body: current });
      continue;
    }
    if (isHeading) {
      // A heading always starts the next group: a clause never inherits the heading of the
      // section before it.
      heading = trimmed;
      current = null;
      continue;
    }
    if (current) current.push(trimmed);
    else clauses.push({ heading, body: [trimmed] });
  }
  return clauses
    .map((clause, index) => ({
      text: clause.heading ? `${clause.heading} — ${clause.body.join(' ')}` : clause.body.join(' '),
      location: `clause:${String(index + 1)}`,
    }))
    .filter((chunk) => chunk.text.length > 0);
}

/** A product sheet keeps one product per chunk: a blank line or a heading starts the next one. */
function productSheetChunks(input: ChunkInput): SourceChunk[] {
  const blocks = input.content.split(/\r?\n\s*\r?\n/).map((block) => block.trim()).filter(Boolean);
  const products = blocks.length > 1 ? blocks : input.content.split(/\r?\n(?=[^\s:]{1,60}:\s*$)/).map((block) => block.trim()).filter(Boolean);
  return products.map((text, index) => ({ text, location: `product:${String(index + 1)}` }));
}

/** Cuts a source by its template. Pure: the same input always yields the same chunks. */
export function chunkByTemplate(input: ChunkInput): SourceChunk[] {
  switch (input.template) {
    case 'price_table': return priceTableChunks(input);
    case 'qa_pairs': return qaPairChunks(input);
    case 'return_policy': return returnPolicyChunks(input);
    case 'product_sheet': return productSheetChunks(input);
    case 'prose':
    default: return proseChunks(input);
  }
}
