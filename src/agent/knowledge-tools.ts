import { isRecord } from '../mcp/records';
import type { BrandKnowledgeStore } from './brand-knowledge';
import type { ToolRegistry } from './tools';

/**
 * #455: the two BrandBrain read tools a customer turn may mount. The grounding plan
 * decides which one a turn offers — search in search mode, read-document in direct-read
 * mode — so the model can never search when the owner chose direct-read, or vice versa.
 * Both are public_catalog reads (#439): brand facts the owner ingested for customer
 * answers, carrying no contact PII.
 */
export function registerKnowledgeTools(
  registry: ToolRegistry,
  brandId: string,
  knowledge: Pick<BrandKnowledgeStore, 'retrieve' | 'readDocument'>
): void {
  registry.register(brandId, {
    name: 'brand.search_knowledge',
    kind: 'read',
    customerLane: 'public_catalog',
    scope: 'knowledge:read',
    trust: 'official',
    description: 'Search the brand knowledge base for evidence answering a question. Returns cited excerpts, or an empty result when nothing matches — never invent facts the excerpts do not state.',
    parameters: {
      type: 'OBJECT',
      properties: {
        question: { type: 'STRING' },
        limit: { type: 'INTEGER' }
      },
      required: ['question']
    },
    validate: (v): v is { question: string; limit?: number } =>
      isRecord(v) &&
      typeof v.question === 'string' &&
      v.question.trim().length > 0 &&
      v.question.length <= 2000 &&
      (v.limit === undefined || (typeof v.limit === 'number' && Number.isSafeInteger(v.limit) && v.limit >= 1 && v.limit <= 10)),
    execute: async ({ question, limit }) => {
      const result = await knowledge.retrieve({ brandId, question, limit: limit ?? 5 });
      return {
        answerability: result.answerability,
        evidence: result.evidence.map((hit) => ({
          sourceId: hit.sourceId,
          versionId: hit.versionId,
          location: hit.location,
          authority: hit.authority,
          score: hit.score,
          text: hit.text
        }))
      };
    }
  });

  registry.register(brandId, {
    name: 'brand.read_document',
    kind: 'read',
    customerLane: 'public_catalog',
    scope: 'knowledge:read',
    trust: 'official',
    description: 'Read one brand document by sourceId from the knowledge index (read_brand_document). Returns the current version text with chunk locations; ground factual answers in what it states.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sourceId: { type: 'STRING' }
      },
      required: ['sourceId']
    },
    validate: (v): v is { sourceId: string } =>
      isRecord(v) && typeof v.sourceId === 'string' && v.sourceId.trim().length > 0 && v.sourceId.length <= 128,
    execute: async ({ sourceId }) => {
      const document = knowledge.readDocument(brandId, sourceId.trim());
      return document.found
        ? document
        : { found: false, reason: 'No active document with that sourceId exists for this brand' };
    }
  });
}
