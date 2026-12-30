/**
 * #1084: what a Compile step would produce from one BrandBrain source, read out of the chunks the
 * source already stores, deterministically and without a model call.
 *
 * This is a preview, not the artifact store: nothing here is saved, nothing is enabled, and no
 * approved artifact reaches a customer reply. It exists so the owner can see the shape compilation
 * would take before anyone commits to storage, a model call or an approval flow.
 */

/**
 * #1084: whether the compile preview is served at all. Off unless WA_BRAND_COMPILE_PREVIEW is on,
 * so an install that has not asked for it sees no new behaviour.
 */
export function brandCompilePreviewEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = (env.WA_BRAND_COMPILE_PREVIEW ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

/** One stored chunk, as the knowledge store returns it. */
export interface CompileChunk {
  content: string;
  /** Where in the source the chunk sits, as the store recorded it. */
  location: string;
}

export interface CompiledOutlineEntry {
  location: string;
  chunks: number;
  /** The first meaningful line of the section, so the owner recognises it. */
  opening: string;
}

export interface CompiledFaqEntry {
  question: string;
  answer: string;
  location: string;
}

export interface CompiledPlaybook {
  title: string;
  location: string;
  steps: string[];
}

export interface CompiledArtifacts {
  outline: CompiledOutlineEntry[];
  faq: CompiledFaqEntry[];
  playbook: CompiledPlaybook[];
  counts: { outline: number; faq: number; playbook: number };
  /** True when the preview stopped at a cap, so the owner knows it did not read everything. */
  truncated: boolean;
  /** What the preview could not do, in words the owner can act on. */
  notes: string[];
}

const MAX_CHUNKS = 200;
const MAX_FAQ = 100;
const MAX_PLAYBOOKS = 50;
const MAX_LINE = 300;
const MAX_STEPS = 20;

const QUESTION_MARK = /[?؟]/;
const NUMBERED_STEP = /^\s*(?:\d{1,2}|[٠-٩]{1,2})\s*[.)\-–]\s+(.+)$/u;
const QUESTION_LINE = /^\s*(?:Q|س|سؤال)\s*[:：.-]\s*(.+)$/iu;
const ANSWER_LINE = /^\s*(?:A|ج|جواب|إجابة)\s*[:：.-]\s*(.+)$/iu;
const HEADING_LINE = /^\s*(?:#{1,6}\s+|\*\*)(.+?)(?:\*\*)?\s*$/;

const tidy = (line: string): string => line.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE);

/** A line that reads as a heading: short, unpunctuated, and not a sentence. */
function isHeading(line: string): boolean {
  const value = line.trim();
  if (!value || value.length > 80) return false;
  if (HEADING_LINE.test(value)) return true;
  return !/[.!?؟:،,]$/u.test(value) && value.split(/\s+/).length <= 8;
}

function linesOf(chunk: CompileChunk): string[] {
  return chunk.content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function outlineOf(chunks: readonly CompileChunk[]): CompiledOutlineEntry[] {
  const byLocation = new Map<string, CompiledOutlineEntry>();
  for (const chunk of chunks) {
    const location = chunk.location.trim();
    const opening = linesOf(chunk)[0];
    if (!opening) continue;
    const entry = byLocation.get(location);
    if (entry) entry.chunks += 1;
    else byLocation.set(location, { location, chunks: 1, opening: tidy(opening) });
  }
  return [...byLocation.values()];
}

function faqOf(chunks: readonly CompileChunk[]): CompiledFaqEntry[] {
  const entries: CompiledFaqEntry[] = [];
  for (const chunk of chunks) {
    const lines = linesOf(chunk);
    let pendingQuestion: string | undefined;
    for (const line of lines) {
      const question = QUESTION_LINE.exec(line)?.[1];
      if (question) {
        pendingQuestion = tidy(question);
        continue;
      }
      const answer = ANSWER_LINE.exec(line)?.[1];
      if (answer && pendingQuestion) {
        entries.push({ question: pendingQuestion, answer: tidy(answer), location: chunk.location.trim() });
        pendingQuestion = undefined;
        continue;
      }
      // A line that asks a question and the next line that answers it: the common shape of a
      // policy or menu written as prose rather than as Q/A pairs.
      if (QUESTION_MARK.test(line)) {
        const index = lines.indexOf(line);
        const next = lines[index + 1];
        if (next && !QUESTION_MARK.test(next)) {
          entries.push({ question: tidy(line), answer: tidy(next), location: chunk.location.trim() });
        }
      }
    }
  }
  return entries;
}

function playbookOf(chunks: readonly CompileChunk[]): CompiledPlaybook[] {
  const playbooks: CompiledPlaybook[] = [];
  for (const chunk of chunks) {
    const lines = linesOf(chunk);
    let title = '';
    let steps: string[] = [];
    const flush = () => {
      if (steps.length >= 2) playbooks.push({ title: title || chunk.location.trim(), location: chunk.location.trim(), steps: steps.slice(0, MAX_STEPS) });
      steps = [];
    };
    for (const line of lines) {
      const step = NUMBERED_STEP.exec(line)?.[1];
      if (step) {
        steps.push(tidy(step));
        continue;
      }
      if (steps.length > 0) flush();
      if (isHeading(line)) title = tidy(line);
    }
    flush();
  }
  return playbooks;
}

/**
 * The preview. Deterministic: the same chunks always produce the same artifacts, so the owner can
 * compare two reads and a test can pin the shape.
 */
export function compileBrandArtifacts(chunks: readonly CompileChunk[]): CompiledArtifacts {
  const notes: string[] = [];
  const bounded = chunks.slice(0, MAX_CHUNKS);
  const truncated = chunks.length > bounded.length;
  if (truncated) notes.push(`Read the first ${MAX_CHUNKS} chunks of ${chunks.length}; the rest was not read.`);
  if (bounded.length === 0) notes.push('This source holds no chunks yet, so there is nothing to compile.');
  const outline = outlineOf(bounded);
  const faq = faqOf(bounded).slice(0, MAX_FAQ);
  const playbook = playbookOf(bounded).slice(0, MAX_PLAYBOOKS);
  if (faq.length === 0) notes.push('No question-and-answer pairs were found; a source written as Q/A lines or as questions followed by answers produces them.');
  if (playbook.length === 0) notes.push('No numbered steps were found, so there is no case playbook to propose.');
  if (bounded.some((chunk) => !chunk.location.trim())) notes.push('Some chunks carry no location, so their artifacts cannot be traced back to a place in the source.');
  return { outline, faq, playbook, counts: { outline: outline.length, faq: faq.length, playbook: playbook.length }, truncated, notes };
}
