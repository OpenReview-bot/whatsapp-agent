import { renderOriginLine } from '../attribution/context';
import type { MemoryStore } from './memory-store';
import type { ExperienceEvolutionLedger } from './experience-ledger';
import type { EnterpriseMemoryRecord } from './enterprise-memory';

export type ContextLevel = 0 | 1 | 2;
export type ContextDomain = 'memory' | 'dossier' | 'fold' | 'experience';

export interface ContextTierHit {
  uri: string;
  domain: ContextDomain;
  level: ContextLevel;
  score: number;
  baseScore: number;
  timeDecayFactor: number;
  hotnessFactor: number;
  abstractL0: string;
  overviewL1?: string;
  contentL2?: string;
  category?: string;
  updatedAt: number;
}

export interface ContextFindOptions {
  brandId?: string;
  chatId?: string;
  query: string;
  domains?: ContextDomain[];
  level?: ContextLevel;
  limit?: number;
  eventsTimeDecayProtection?: boolean;
  now?: number;
}

export interface ParsedContextUri {
  raw: string;
  domain: ContextDomain;
  brandId: string;
  chatId?: string;
  itemId?: string;
}

const EVERGREEN_CATEGORIES = new Set(['preference', 'procedure', 'profile', 'skill']);
const HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;

export function parseContextUri(uri: string): ParsedContextUri {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('ctx://')) {
    throw new Error(`Invalid context URI (must start with ctx://): ${uri}`);
  }
  const rest = trimmed.slice('ctx://'.length);
  const parts = rest.split('/').filter(Boolean);

  if (parts[0] === 'contacts' && parts.length >= 3) {
    const chatId = decodeURIComponent(parts[1] ?? '');
    const section = parts[2];
    if (section === 'dossier' && parts.length === 3) {
      return { raw: trimmed, domain: 'dossier', brandId: 'default', chatId };
    }
    if (section === 'memories' && parts.length >= 4) {
      return { raw: trimmed, domain: 'memory', brandId: 'default', chatId, itemId: decodeURIComponent(parts[3] ?? '') };
    }
    if (section === 'folds' && parts.length >= 4) {
      return { raw: trimmed, domain: 'fold', brandId: 'default', chatId, itemId: decodeURIComponent(parts[3] ?? '') };
    }
  }

  if (parts[0] === 'brands' && parts.length >= 4 && parts[2] === 'experiences') {
    return {
      raw: trimmed,
      domain: 'experience',
      brandId: decodeURIComponent(parts[1] ?? 'default'),
      itemId: decodeURIComponent(parts[3] ?? ''),
    };
  }

  throw new Error(`Unsupported context URI structure: ${uri}`);
}

export function computeTimeDecayFactor(
  updatedAt: number,
  category: string | undefined,
  now: number,
  decayProtection: boolean
): number {
  if (!decayProtection || (category && EVERGREEN_CATEGORIES.has(category))) {
    return 1;
  }
  const ageMs = Math.max(0, now - updatedAt);
  // Exponential half-life decay bounded to [0.25, 1.0] so historical facts remain reachable.
  return Math.max(0.25, Math.exp((-ageMs * Math.LN2) / HALF_LIFE_MS));
}

export function computeHotnessFactor(accessCount: number): number {
  const safeCount = Math.max(0, accessCount);
  return Math.round((1 + 0.15 * Math.log1p(safeCount)) * 1000) / 1000;
}

function toAbstractL0(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= 140 ? singleLine : `${singleLine.slice(0, 137)}...`;
}

function toOverviewL1(label: string, text: string, meta?: string): string {
  const clean = text.trim();
  const body = clean.length <= 460 ? clean : `${clean.slice(0, 457)}...`;
  return meta ? `[${label}] (${meta})\n${body}` : `[${label}]\n${body}`;
}

/**
 * Clean-room tiered context engine inspired by OpenViking's L0/L1/L2 virtualization,
 * deterministic ctx:// URIs, category-aware time-decay, and hotness scoring.
 */
export class ContextTierEngine {
  constructor(
    private readonly deps: {
      memoryStore: MemoryStore;
      experienceLedger?: ExperienceEvolutionLedger;
      onExplicitRead?: (uri: string) => void;
    }
  ) {}

  /** Attribution is reporting context: if it cannot be read, the dossier still resolves. */
  private originOf(brandId: string, chatId: string) {
    try {
      return this.deps.memoryStore.getAttributionStore().getOrigin(brandId, chatId);
    } catch {
      return undefined;
    }
  }

  abstract(uri: string): string | null {
    const item = this.resolve(uri, 0);
    return item ? item.abstractL0 : null;
  }

  overview(uri: string): string | null {
    const item = this.resolve(uri, 1);
    return item ? (item.overviewL1 ?? item.abstractL0) : null;
  }

  read(uri: string): string | null {
    const item = this.resolve(uri, 2);
    if (!item) return null;
    this.deps.onExplicitRead?.(uri);
    return item.contentL2 ?? item.overviewL1 ?? item.abstractL0;
  }

  private resolve(uri: string, level: ContextLevel): ContextTierHit | null {
    const parsed = parseContextUri(uri);
    const now = Date.now();

    if (parsed.domain === 'dossier' && parsed.chatId) {
      const dossier = this.deps.memoryStore.getDossier(parsed.chatId);
      if (!dossier) return null;
      const facts = dossier.facts ?? [];
      const commitments = dossier.commitments ?? [];
      // #463: where this conversation came from, so the agent can weigh an ad lead against
      // an organic one. The click id is deliberately not rendered here.
      const origin = renderOriginLine(this.originOf(parsed.brandId, parsed.chatId));
      const summary = `Stage: ${dossier.stage || 'lead'} | Facts: ${facts.length} | Commitments: ${commitments.length}${origin ? ` | Origin: ${origin}` : ''}`;
      const detail = [
        `Stage: ${dossier.stage || 'lead'}`,
        ...(origin ? [`Origin: ${origin}`] : []),
        `Facts:\n${facts.map((f) => `- ${f}`).join('\n') || '- none'}`,
        `Commitments:\n${commitments.map((c) => `- ${c}`).join('\n') || '- none'}`,
      ].join('\n');
      return {
        uri: parsed.raw,
        domain: 'dossier',
        level,
        score: 1,
        baseScore: 1,
        timeDecayFactor: 1,
        hotnessFactor: 1,
        abstractL0: toAbstractL0(summary),
        overviewL1: level >= 1 ? toOverviewL1('Contact Dossier', detail) : undefined,
        contentL2: level >= 2 ? detail : undefined,
        category: 'profile',
        updatedAt: dossier.updatedAt ?? now,
      };
    }

    if (parsed.domain === 'memory' && parsed.chatId && parsed.itemId) {
      const memories = this.deps.memoryStore.getEnterpriseMemories({
        brandId: parsed.brandId,
        scope: 'contact',
        scopeId: parsed.chatId,
        limit: 200,
      });
      const match = memories.find((m) => m.id === parsed.itemId);
      if (!match) return null;
      return this.memoryToHit(match, level, now, true, 1);
    }

    if (parsed.domain === 'fold' && parsed.chatId && parsed.itemId) {
      const folds = this.deps.memoryStore.getFolds(parsed.chatId);
      const fold = folds.find((f) => f.id === parsed.itemId);
      if (!fold) return null;
      const factsText = fold.factsExtracted?.length ? `\nFacts: ${fold.factsExtracted.join('; ')}` : '';
      const full = `Topic: ${fold.topic} (Tier ${fold.tier}, ${fold.messageCount} msgs)\n${fold.summary}${factsText}`;
      return {
        uri: parsed.raw,
        domain: 'fold',
        level,
        score: 1,
        baseScore: 1,
        timeDecayFactor: 1,
        hotnessFactor: 1,
        abstractL0: toAbstractL0(`${fold.topic}: ${fold.summary}`),
        overviewL1: level >= 1 ? toOverviewL1(`Fold T${fold.tier}`, full) : undefined,
        contentL2: level >= 2 ? full : undefined,
        category: 'fold',
        updatedAt: fold.createdAt,
      };
    }

    if (parsed.domain === 'experience' && this.deps.experienceLedger) {
      const exp = this.deps.experienceLedger.getExperienceByUri(parsed.raw);
      if (!exp) return null;
      return {
        uri: exp.uri,
        domain: 'experience',
        level,
        score: 1,
        baseScore: 1,
        timeDecayFactor: 1,
        hotnessFactor: 1,
        abstractL0: exp.abstractL0,
        overviewL1: level >= 1 ? exp.overviewL1 : undefined,
        contentL2: level >= 2 ? exp.strategyL2 : undefined,
        category: 'experience',
        updatedAt: exp.updatedAt,
      };
    }

    return null;
  }

  private memoryToHit(
    mem: EnterpriseMemoryRecord,
    level: ContextLevel,
    now: number,
    decayProtection: boolean,
    baseScore: number
  ): ContextTierHit {
    const timeDecayFactor = computeTimeDecayFactor(mem.updatedAt, mem.category, now, decayProtection);
    const hotnessFactor = computeHotnessFactor(mem.accessCount);
    const score = Math.round(baseScore * timeDecayFactor * hotnessFactor * 1000) / 1000;
    const uri = `ctx://contacts/${encodeURIComponent(mem.scopeId)}/memories/${encodeURIComponent(mem.id)}`;
    return {
      uri,
      domain: 'memory',
      level,
      score,
      baseScore: Math.round(baseScore * 1000) / 1000,
      timeDecayFactor: Math.round(timeDecayFactor * 1000) / 1000,
      hotnessFactor,
      abstractL0: toAbstractL0(`[${mem.category}] ${mem.textOriginal}`),
      overviewL1: level >= 1 ? toOverviewL1(`Memory:${mem.category}`, mem.textOriginal, `hits=${mem.accessCount}`) : undefined,
      contentL2: level >= 2 ? mem.textOriginal : undefined,
      category: mem.category,
      updatedAt: mem.updatedAt,
    };
  }

  async find(options: ContextFindOptions): Promise<ContextTierHit[]> {
    const brandId = options.brandId ?? 'default';
    const level: ContextLevel = options.level ?? 0;
    const limit = Math.max(1, Math.min(25, options.limit ?? 6));
    const now = options.now ?? Date.now();
    const decayProtection = options.eventsTimeDecayProtection ?? true;
    const domains = new Set<ContextDomain>(
      options.domains ?? ['memory', 'fold', 'experience']
    );

    const hits: ContextTierHit[] = [];

    if (domains.has('memory') && options.chatId) {
      const results = await this.deps.memoryStore.searchEnterpriseMemory({
        brandId,
        scope: 'contact',
        scopeId: options.chatId,
        query: options.query,
        limit: limit * 2,
      });
      for (const r of results) {
        hits.push(this.memoryToHit(r.record, level, now, decayProtection, Math.max(0.1, r.score)));
      }
    }

    if (domains.has('fold') && options.chatId) {
      const queryLower = options.query.toLowerCase();
      const terms = queryLower.split(/\s+/).filter((t) => t.length >= 2);
      const folds = this.deps.memoryStore
        .getFolds(options.chatId, undefined, 50)
        .filter((fold) => {
          if (terms.length === 0) return true;
          const hay = `${fold.topic} ${fold.summary} ${(fold.factsExtracted ?? []).join(' ')}`.toLowerCase();
          return terms.some((term) => hay.includes(term));
        })
        .slice(0, limit);
      for (const fold of folds) {
        const timeDecayFactor = computeTimeDecayFactor(fold.createdAt, 'fold', now, decayProtection);
        const baseScore = 0.65;
        const score = Math.round(baseScore * timeDecayFactor * 1000) / 1000;
        const factsText = fold.factsExtracted?.length ? `\nFacts: ${fold.factsExtracted.join('; ')}` : '';
        const full = `Topic: ${fold.topic} (Tier ${fold.tier}, ${fold.messageCount} msgs)\n${fold.summary}${factsText}`;
        hits.push({
          uri: `ctx://contacts/${encodeURIComponent(options.chatId)}/folds/${encodeURIComponent(fold.id)}`,
          domain: 'fold',
          level,
          score,
          baseScore,
          timeDecayFactor: Math.round(timeDecayFactor * 1000) / 1000,
          hotnessFactor: 1,
          abstractL0: toAbstractL0(`${fold.topic}: ${fold.summary}`),
          overviewL1: level >= 1 ? toOverviewL1(`Fold T${fold.tier}`, full) : undefined,
          contentL2: level >= 2 ? full : undefined,
          category: 'fold',
          updatedAt: fold.createdAt,
        });
      }
    }

    if (domains.has('experience') && this.deps.experienceLedger) {
      const recalled = this.deps.experienceLedger.recallExperiences({
        brandId,
        query: options.query,
        limit,
      });
      for (const item of recalled) {
        hits.push({
          uri: item.record.uri,
          domain: 'experience',
          level,
          score: item.score,
          baseScore: item.score,
          timeDecayFactor: 1,
          hotnessFactor: 1,
          abstractL0: item.record.abstractL0,
          overviewL1: level >= 1 ? item.record.overviewL1 : undefined,
          contentL2: level >= 2 ? item.record.strategyL2 : undefined,
          category: 'experience',
          updatedAt: item.record.updatedAt,
        });
      }
    }

    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return hits.slice(0, limit);
  }
}
