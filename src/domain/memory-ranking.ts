/**
 * Retrieval scoring for enterprise memory, moved out of enterprise-memory.ts (#270) with no
 * behavior change: the semantic result cache, BM25+ scoring, lexical similarity (trigrams, token
 * overlap, negation) and cosine similarity.
 */
/**
 * Enterprise Agentic Memory Engine
 *
 * Inspired by Dhakira (https://github.com/h9-tec/Dhakira).
 * Combines:
 *  - Dialect-aware Arabic normalization & token compression
 *  - AUDN consolidation cycle (Add / Update / Delete / Noop) with zero-LLM fast path
 *  - Temporal Entity-Relationship Knowledge Graph
 *  - Zero-LLM Hybrid Retrieval (BM25+ + Graph + optional Vector) with RRF Fusion
 *  - Bounded O(1) Semantic Extraction Cache
 *  - Fail-closed credential screening & brand/scope isolation
 */

import { createHash } from 'node:crypto';
import {
  type ArabicNormalizer,
  consonantSkeleton,
  defaultArabicNormalizer,
  extractTokenBigrams,
  isSearchStopword,
  stemBilingualToken,
} from './arabic-normalizer';

export interface SemanticCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Bounded O(1) FIFO/LRU semantic cache for extraction and consolidation calls.
 */
export class SemanticMemoryCache<T = unknown> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(options: SemanticCacheOptions = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 512);
    this.ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60 * 1000);
  }

  private makeKey(input: string): string {
    return createHash('sha256').update(input).digest('hex');
  }

  get(input: string, now = Date.now()): T | undefined {
    const key = this.makeKey(input);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh insertion order for O(1) LRU
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(input: string, value: T, now = Date.now()): void {
    const key = this.makeKey(input);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface BM25ScoredItem<T> {
  item: T;
  score: number;
}

function buildDocumentFeatureCounts(tokens: ReadonlyArray<string>): Map<string, number> {
  const tfMap = new Map<string, number>();
  const bump = (key: string) => {
    tfMap.set(key, (tfMap.get(key) ?? 0) + 1);
  };

  for (const token of tokens) {
    bump(`e:${token}`);
    const stem = stemBilingualToken(token);
    bump(`s:${stem}`);
    const skel = consonantSkeleton(stem);
    if (skel) {
      bump(`c:${skel}`);
    }
  }

  for (const bigram of extractTokenBigrams(tokens)) {
    bump(`b:${bigram}`);
  }

  return tfMap;
}

/**
 * Stateless Arabic-aware multi-layer BM25+ ranker over arbitrary document collections.
 */
export function scoreBM25Plus<T>(
  query: string,
  documents: ReadonlyArray<T>,
  extractText: (doc: T) => string,
  normalizer: ArabicNormalizer = defaultArabicNormalizer,
  k1 = 1.5,
  b = 0.75,
  delta = 1.0
): BM25ScoredItem<T>[] {
  const rawQueryTokens = normalizer.tokenizeForLexicalSearch(query);
  if (rawQueryTokens.length === 0 || documents.length === 0) return [];

  const nonStopQueryTokens = rawQueryTokens.filter((t) => !isSearchStopword(t));
  const useStopwordFilter = nonStopQueryTokens.length > 0;
  const queryTokens = useStopwordFilter ? nonStopQueryTokens : rawQueryTokens;

  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  const queryTerms = uniqueQueryTokens.map((token) => {
    const stem = stemBilingualToken(token);
    return {
      exactKey: `e:${token}`,
      stemKey: `s:${stem}`,
      skelKey: (() => {
        const skel = consonantSkeleton(stem);
        return skel ? `c:${skel}` : null;
      })(),
    };
  });
  const uniqueQueryBigramKeys = Array.from(
    new Set(extractTokenBigrams(queryTokens).map((bg) => `b:${bg}`))
  );

  const trackedKeys = new Set<string>(uniqueQueryBigramKeys);
  for (const term of queryTerms) {
    trackedKeys.add(term.exactKey);
    trackedKeys.add(term.stemKey);
    if (term.skelKey) trackedKeys.add(term.skelKey);
  }

  const docEntries = documents.map((doc) => {
    const rawTokens = normalizer.tokenizeForLexicalSearch(extractText(doc));
    const tokens = useStopwordFilter ? rawTokens.filter((t) => !isSearchStopword(t)) : rawTokens;
    const tfMap = tokens.length > 0 ? buildDocumentFeatureCounts(tokens) : new Map<string, number>();
    return { len: tokens.length, tfMap };
  });

  const totalLen = docEntries.reduce((acc, entry) => acc + entry.len, 0);
  const avgDocLen = totalLen > 0 ? totalLen / docEntries.length : 1;

  const docFreq = new Map<string, number>();
  for (const entry of docEntries) {
    if (entry.len === 0) continue;
    for (const key of trackedKeys) {
      if (entry.tfMap.has(key)) {
        docFreq.set(key, (docFreq.get(key) ?? 0) + 1);
      }
    }
  }

  const N = documents.length;
  const scored: BM25ScoredItem<T>[] = [];

  const bm25TermScore = (tf: number, df: number, lenNorm: number): number => {
    const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
    const tfComponent = ((tf * (k1 + 1)) / (tf + k1 * lenNorm)) + delta;
    return idf * tfComponent;
  };

  for (let i = 0; i < documents.length; i++) {
    const entry = docEntries[i];
    if (!entry || entry.len === 0) continue;

    let score = 0;
    let matchedDistinctQueryTerms = 0;
    const lenNorm = 1 - b + b * (entry.len / avgDocLen);

    for (const term of queryTerms) {
      const exactTf = entry.tfMap.get(term.exactKey) ?? 0;
      if (exactTf > 0) {
        score += 1.0 * bm25TermScore(exactTf, docFreq.get(term.exactKey) ?? 0, lenNorm);
        matchedDistinctQueryTerms++;
        continue;
      }

      const stemTf = entry.tfMap.get(term.stemKey) ?? 0;
      if (stemTf > 0) {
        score += 0.72 * bm25TermScore(stemTf, docFreq.get(term.stemKey) ?? 0, lenNorm);
        matchedDistinctQueryTerms++;
        continue;
      }

      if (term.skelKey) {
        const skelTf = entry.tfMap.get(term.skelKey) ?? 0;
        if (skelTf > 0) {
          score += 0.45 * bm25TermScore(skelTf, docFreq.get(term.skelKey) ?? 0, lenNorm);
          matchedDistinctQueryTerms++;
        }
      }
    }

    for (const bigramKey of uniqueQueryBigramKeys) {
      const bgTf = entry.tfMap.get(bigramKey) ?? 0;
      if (bgTf > 0) {
        score += 1.5 * bm25TermScore(bgTf, docFreq.get(bigramKey) ?? 0, lenNorm);
      }
    }

    if (score > 0) {
      score *= 1 + 0.45 * (matchedDistinctQueryTerms / queryTerms.length);
      const doc = documents[i];
      if (doc !== undefined) {
        scored.push({ item: doc, score });
      }
    }
  }

  scored.sort((a, bItem) => bItem.score - a.score);
  return scored;
}

/**
 * Fast lexical similarity (token Jaccard + character trigram Dice) in [0, 1].
 */
export function computeLexicalSimilarity(
  a: string,
  b: string,
  normalizer: ArabicNormalizer = defaultArabicNormalizer
): number {
  const normA = normalizer.normalizeForSearch(a);
  const normB = normalizer.normalizeForSearch(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = new Set(normalizer.tokenizeForSearch(normA));
  const tokensB = new Set(normalizer.tokenizeForSearch(normB));

  let tokenIntersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) tokenIntersection++;
  }
  const tokenUnion = tokensA.size + tokensB.size - tokenIntersection;
  const jaccard = tokenUnion > 0 ? tokenIntersection / tokenUnion : 0;

  const trigramsA = extractTrigrams(normA);
  const trigramsB = extractTrigrams(normB);
  let trigramIntersection = 0;
  for (const g of trigramsA) {
    if (trigramsB.has(g)) trigramIntersection++;
  }
  const trigramTotal = trigramsA.size + trigramsB.size;
  const dice = trigramTotal > 0 ? (2 * trigramIntersection) / trigramTotal : 0;

  return 0.55 * jaccard + 0.45 * dice;
}

function extractTrigrams(text: string): Set<string> {
  const padded = `  ${text}  `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

const NEGATION_TOKENS = new Set([
  'لا', 'لم', 'لن', 'ليس', 'ليست', 'غير', 'مش', 'مفيش', 'بدون', 'الغاء',
  'not', 'no', 'never', 'neither', 'without', 'cancel', 'cancelled', 'canceled',
]);

export function countNegations(tokens: ReadonlyArray<string>): number {
  let count = 0;
  for (const t of tokens) {
    if (NEGATION_TOKENS.has(t)) count++;
  }
  return count;
}

export function cosineSimilarity(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}
