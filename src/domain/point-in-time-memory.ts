import type { MemoryStore } from './memory-store';

/** #270: the point-in-time memory view, split out of memory-store.ts. */

/**
 * Kumo-inspired Point-in-Time Memory View.
 * Enforces strict temporal isolation so replay/simulation never sees messages,
 * folds, dossiers, contact memories, or graph versions recorded after `asOfTimestamp`.
 */
export function createPointInTimeMemoryView(memory: MemoryStore, asOfTimestamp: number): MemoryStore {
  if (!Number.isFinite(asOfTimestamp)) {
    throw new Error('Invalid point-in-time cutoff timestamp');
  }
  return new Proxy(memory, {
    get(target, prop, receiver) {
      switch (prop) {
        case 'getMessages':
          return (chatId: string, limit = 20) => target.getMessages(chatId, limit, asOfTimestamp);
        case 'getFolds':
          return (chatId: string, tier?: 1 | 2 | 3, limit = 500) =>
            target.getFolds(chatId, tier, limit, asOfTimestamp);
        case 'getRecentFolds':
          return (chatId: string, tier: 1 | 2 | 3, limit = 20) =>
            target.getRecentFolds(chatId, tier, limit, asOfTimestamp);
        case 'getDossier':
          return (chatId: string) => target.getDossier(chatId, asOfTimestamp);
        case 'getContactMemories':
          return (brandId: string, jid: string) => target.getContactMemories(brandId, jid, asOfTimestamp);
        case 'getMemoryGraphNeighbors':
          return (brandId: string, scopeId: string, query: string, depth = 2, limit = 30, asOf?: number, knownAt?: number) => {
            if (asOf !== undefined && !Number.isFinite(asOf)) {
              throw new Error('Invalid asOf timestamp');
            }
            if (knownAt !== undefined && !Number.isFinite(knownAt)) {
              throw new Error('Invalid knownAt timestamp');
            }
            const effectiveAsOf = asOf !== undefined ? Math.min(asOf, asOfTimestamp) : asOfTimestamp;
            const effectiveKnownAt = knownAt !== undefined ? Math.min(knownAt, asOfTimestamp) : asOfTimestamp;
            return target.getMemoryGraphNeighbors(brandId, scopeId, query, depth, limit, effectiveAsOf, effectiveKnownAt);
          };
        default: {
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      }
    }
  });
}
