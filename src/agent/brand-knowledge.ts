import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { existingDataFilePath } from '../persistence/sqlite/data-files';

import { isCustomerKnowledgeSources } from '../domain/assistant-settings';
import { chunkByTemplate, isChunkTemplate, type ChunkTemplate } from '../domain/chunk-templates';
import type { CustomerKnowledgeSource, KnowledgeMode } from '../domain/types';

/** #978: the template path is off by default; without the flag every source is cut as before. */
function chunkTemplateEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env.WA_BRAND_CHUNK_TEMPLATES;
  return value === '1' || value === 'true';
}

export interface CustomerKnowledgeResult {
  available: boolean;
  chunks: string[];
  truncated: boolean;
}

export type SourceAuthority = 'official' | 'working' | 'external';
export type SourceType = 'text' | 'faq' | 'csv';
export interface KnowledgeInput {
  brandId: string;
  type: SourceType;
  locator: string;
  content: string;
  authority: SourceAuthority;
  locale?: string;
  /** #978: how to cut this source. Absent is the cut that shipped before templates existed. */
  chunkTemplate?: ChunkTemplate;
}
export interface SourceConflict {
  field:'returns_days';
  values:number[];
  sourceIds:string[];
  versionIds:string[];
}
export interface Evidence {
  sourceId: string;
  versionId: string;
  text: string;
  location: string;
  authority: SourceAuthority;
  lastChecked: number;
  score: number;
}
interface RawChunkRow {
  source_id: string;
  authority: string;
  version_id: string;
  last_checked: number;
  content: string;
  location: string;
  embedding_json?: string | null;
}
interface RawSourceRow {
  source_id: string;
  type: string;
  locator: string;
  authority: string;
  version_id: string;
  last_checked: number;
}
export type EmbeddingProvider = (text: string) => Promise<number[]>;

function checkedAuthority(value: string): SourceAuthority {
  if (value === 'official' || value === 'working' || value === 'external') return value;
  throw new Error('Invalid persisted source authority');
}

function decodeEmbedding(json: string | null | undefined): number[] | undefined {
  if (!json) return undefined;
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value) || !value.every((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))) {
    return undefined;
  }
  return value;
}

function sha(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
function normalized(text: string, maxDepth = 1): string {
  if (maxDepth < 1) return text;
  return text.toLowerCase().normalize('NFKC').replace(/[\u064b-\u065f\u0670]/g, '').replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي');
}
function terms(text: string) {
  return [...new Set(normalized(text).match(/[\p{L}\p{N}]+/gu) ?? [])];
}
function cosine(a: number[] | undefined, b: number[] | undefined) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  const dot = a.reduce((v,x,i)=>v+x*(b[i]??0),0);
  const lenA = Math.sqrt(a.reduce((v,x)=>v+x*x,0));
  const lenB = Math.sqrt(b.reduce((v,x)=>v+x*x,0));
  return lenA && lenB ? dot/(lenA*lenB) : 0;
}

/** #458: the semantic score a chunk must reach to count as a match; the flywheel
 * gaps aggregator measures near-misses against this threshold. */
export const RETRIEVE_MATCH_THRESHOLD = 0.65;

export interface RetrieveObservation {
  brandId: string;
  bestCandidateScore: number;
  matchThreshold: number;
  evidenceCount: number;
  observedAt: number;
}

export class BrandKnowledgeStore {
  private db: Database;
  private embed?: EmbeddingProvider;
  private observationSink?: (observation: RetrieveObservation) => void;

  /** #458: optional sink recording retrieval outcomes for the flywheel gaps panel. */
  setObservationSink(sink: ((observation: RetrieveObservation) => void) | undefined): void {
    this.observationSink = sink;
  }
  constructor(options: {dbPath?: string; embed?: EmbeddingProvider} = {}) {
    const path = options.dbPath ?? existingDataFilePath('knowledge');
    if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true});
    this.db = openDatabase(path);
    this.embed = options.embed;
    migrateOwnedDatabase(this.db, 'agent.brand_knowledge', [{ version: 1, name: 'baseline', up: (db) => {
      db.run('CREATE TABLE IF NOT EXISTS brand_sources (source_id TEXT PRIMARY KEY, brand_id TEXT NOT NULL, type TEXT NOT NULL, locator TEXT NOT NULL, authority TEXT NOT NULL, locale TEXT, retired INTEGER NOT NULL DEFAULT 0, UNIQUE(brand_id,type,locator))');
      db.run('CREATE TABLE IF NOT EXISTS brand_source_versions (version_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, hash TEXT NOT NULL, current INTEGER NOT NULL, last_checked INTEGER NOT NULL, FOREIGN KEY(source_id) REFERENCES brand_sources(source_id))');
      db.run('CREATE TABLE IF NOT EXISTS knowledge_chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, version_id TEXT NOT NULL, content TEXT NOT NULL, location TEXT NOT NULL, embedding_json TEXT)');
      db.run('CREATE INDEX IF NOT EXISTS idx_knowledge_scope ON knowledge_chunks(source_id,version_id)');
      db.run("CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(normalized_content, tokenize='unicode61')");
    } }]);
    // A repair, so it runs on every open: chunks written without a search row (by a release before the
    // index, or one rolled back to) are indexed without touching their version or retirement history.
    try {
      this.db.run('INSERT INTO knowledge_fts(rowid,normalized_content) SELECT c.id,lower(c.content) FROM knowledge_chunks c WHERE NOT EXISTS (SELECT 1 FROM knowledge_fts f WHERE f.rowid=c.id)');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  async ingest(input: KnowledgeInput): Promise<{sourceId:string; versionId:string; changed:boolean}> {
    if (!input.brandId?.trim() || !input.locator?.trim() || !['faq','csv','text'].includes(input.type)) throw new Error('Invalid brand/source');
    const bytes = Buffer.byteLength(input.content ?? '', 'utf8');
    if (!bytes || bytes > 1024*1024) throw new Error('Source size is invalid');
    const sourceId = sha(JSON.stringify([input.brandId,input.type,input.locator]));
    const hash = sha(input.content);
    const current = this.db.query<{version_id:string;hash:string;retired:number;authority:string;locale:string|null}, [string]>('SELECT v.version_id, v.hash, s.retired, s.authority, s.locale FROM brand_source_versions v JOIN brand_sources s ON s.source_id=v.source_id WHERE v.source_id=? AND v.current=1').get(sourceId);
    if (current && current.hash === hash && !current.retired && current.authority === input.authority && current.locale === (input.locale ?? null)) return {sourceId,versionId:current.version_id,changed:false};
    // #978: a template the owner chose cuts the source; without one (or with the flag off) this is
    // exactly the cut that shipped before templates existed.
    const template = chunkTemplateEnabled() && isChunkTemplate(input.chunkTemplate) ? input.chunkTemplate : 'prose';
    const pieces = chunkByTemplate({ content: input.content, type: input.type, template });
    const chunks: Array<{ text: string; location: string; embedding: string | null }> = [];
    const batchSize = 10;
    for (let i = 0; i < pieces.length; i += batchSize) {
      const batch = pieces.slice(i, i + batchSize);
      const batchChunks = await Promise.all(batch.map(async (piece) => ({
        text: piece.text,
        location: piece.location,
        embedding: this.embed ? JSON.stringify(await this.embed(piece.text)) : null
      })));
      chunks.push(...batchChunks);
    }
    const versionId = randomUUID();
    const write = this.db.transaction(() => {
      const activeCurrent = this.db.query<{version_id:string;hash:string;retired:number;authority:string;locale:string|null}, [string]>('SELECT v.version_id, v.hash, s.retired, s.authority, s.locale FROM brand_source_versions v JOIN brand_sources s ON s.source_id=v.source_id WHERE v.source_id=? AND v.current=1').get(sourceId);
      if (activeCurrent && activeCurrent.hash === hash && !activeCurrent.retired && activeCurrent.authority === input.authority && activeCurrent.locale === (input.locale ?? null)) {
        return { sourceId, versionId: activeCurrent.version_id, changed: false };
      }
      this.db.query('INSERT INTO brand_sources(source_id,brand_id,type,locator,authority,locale,retired) VALUES(?,?,?,?,?,?,0) ON CONFLICT(source_id) DO UPDATE SET authority=excluded.authority,locale=excluded.locale,retired=0').run(sourceId,input.brandId,input.type,input.locator,input.authority,input.locale ?? null);
      this.db.query('UPDATE brand_source_versions SET current=0 WHERE source_id=?').run(sourceId);
      this.db.query('INSERT INTO brand_source_versions(version_id,source_id,hash,current,last_checked) VALUES(?,?,?,1,?)').run(versionId,sourceId,hash,Date.now());
      const stmt=this.db.query('INSERT INTO knowledge_chunks(source_id,version_id,content,location,embedding_json) VALUES(?,?,?,?,?)');
      const index=this.db.query('INSERT INTO knowledge_fts(rowid,normalized_content) VALUES(last_insert_rowid(),?)');
      for(const chunk of chunks) {
        stmt.run(sourceId,versionId,chunk.text,chunk.location,chunk.embedding);
        index.run(normalized(chunk.text));
      }
      return { sourceId, versionId, changed: true };
    });
    return write();
  }

  async retrieve(input: {brandId:string; question:string; limit?:number}) : Promise<{evidence:Evidence[]; answerability:'supported'|'insufficient'; semanticEnabled:boolean;lexicalIndex:'fts5'; bestCandidateScore:number; matchThreshold:number}> {
    if(!input.brandId?.trim() || !input.question?.trim()) return {evidence:[],answerability:'insufficient',semanticEnabled:!!this.embed,lexicalIndex:'fts5',bestCandidateScore:0,matchThreshold:RETRIEVE_MATCH_THRESHOLD};
    const qterms=terms(input.question);
    const qnormalized=normalized(input.question);
    const qembedding=this.embed ? await this.embed(input.question) : undefined;
    const select='SELECT s.source_id,s.authority,v.version_id,v.last_checked,c.content,c.location,c.embedding_json FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1 JOIN knowledge_chunks c ON c.version_id=v.version_id';
    const lexicalQuery=qterms.map(term=>'"'+term.replaceAll('"', '""')+'"').join(' OR ');
    const rows: RawChunkRow[] = this.embed || !lexicalQuery
      ? this.db.query<RawChunkRow, [string]>(select+' WHERE s.brand_id=? AND s.retired=0 LIMIT 500').all(input.brandId)
      : this.db.query<RawChunkRow, [string, string]>(select+" JOIN knowledge_fts ON knowledge_fts.rowid=c.id WHERE s.brand_id=? AND s.retired=0 AND knowledge_fts.normalized_content MATCH ? ORDER BY bm25(knowledge_fts) LIMIT 500").all(input.brandId,lexicalQuery);
    const scored=rows.map(row=>{
      const text=normalized(row.content);
      const matches=qterms.filter(t=>text.includes(t)).length;
      const phrase=qnormalized.length>=3 && text.includes(qnormalized) ? 1 : 0;
      const wordScore= qterms.length ? matches/qterms.length : 0;
      const semantic=cosine(qembedding,decodeEmbedding(row.embedding_json));
      const score=wordScore*0.65+Math.max(semantic,0)*0.3+phrase*0.2+(row.authority==='official'?0.05:0);
      return {sourceId:row.source_id,versionId:row.version_id,text:row.content,location:row.location,authority:checkedAuthority(row.authority),lastChecked:row.last_checked,score,matched:matches>0 || semantic>=RETRIEVE_MATCH_THRESHOLD};
    });
    // #458 additive: the best candidate score survives filtering so the gaps
    // aggregator can separate "KB lacks it" from "threshold too tight".
    // Evidence selection below is unchanged for existing callers.
    const bestCandidateScore=scored.reduce((best,hit)=>Math.max(best,hit.score),0);
    const hits=scored.filter(hit=>hit.matched).toSorted((a,b)=>b.score-a.score);
    const evidence=hits.slice(0,Math.max(1,Math.min(input.limit ?? 5,30))).map(({matched:_matched,...hit}):Evidence=>hit);
    try {
      this.observationSink?.({brandId:input.brandId,bestCandidateScore,matchThreshold:RETRIEVE_MATCH_THRESHOLD,evidenceCount:evidence.length,observedAt:Date.now()});
    } catch {
      // Observation recording never breaks retrieval.
    }
    return {evidence,answerability:evidence.length ? 'supported':'insufficient',semanticEnabled:!!this.embed,lexicalIndex:'fts5',bestCandidateScore,matchThreshold:RETRIEVE_MATCH_THRESHOLD};
  }

  /** Owner-pinned, current official versions only. This customer path never calls embeddings. */
  readCustomerKnowledge(input: {
    brandId: string;
    sourceVersions: readonly CustomerKnowledgeSource[];
    mode: KnowledgeMode;
    question: string;
    /** #1098: how many approved chunks this turn may read; the retrieval depth decides it. */
    limit?: number;
  }): CustomerKnowledgeResult {
    if (!input.brandId.trim() || !isCustomerKnowledgeSources(input.sourceVersions) || !input.sourceVersions.length) {
      return { available: false, chunks: [], truncated: false };
    }
    const pins = input.sourceVersions.flatMap((pin) => [pin.sourceId, pin.versionId]);
    const selection = `
      FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1
      WHERE s.brand_id=? AND s.retired=0 AND s.authority='official'
        AND (s.source_id,v.version_id) IN (${input.sourceVersions.map(() => '(?,?)').join(',')})
    `;
    const args = [input.brandId, ...pins];
    const active = this.db.query<{ enabled: number }, string[]>(`SELECT 1 AS enabled ${selection} LIMIT 1`).get(...args);
    if (!active) return { available: false, chunks: [], truncated: false };

    const approvedVersions = `SELECT v.version_id ${selection}`;
    const lexical = terms(input.question.slice(0, 1600)).slice(0, 24).filter((term) => term.length >= 2)
      .map((term) => '"' + term.replaceAll('"', '""') + '"').join(' OR ');
    if (input.mode !== 'direct_read' && !lexical) return { available: true, chunks: [], truncated: false };
    // #1098: the caller's budget bounds the read; unset keeps the established five. One extra row
    // is fetched so a read that stopped at the budget can still say it was truncated.
    const keep = Math.max(1, Math.min(10, Math.trunc(input.limit ?? 5)));
    const fetch = keep + 1;
    const sql = input.mode === 'direct_read'
      ? `SELECT substr(c.content,1,801) AS content FROM knowledge_chunks c
         WHERE c.version_id IN (${approvedVersions}) ORDER BY c.id LIMIT ${fetch}`
      : `SELECT substr(c.content,1,801) AS content FROM knowledge_fts
         JOIN knowledge_chunks c ON knowledge_fts.rowid=c.id
         WHERE c.version_id IN (${approvedVersions}) AND knowledge_fts.normalized_content MATCH ?
         ORDER BY bm25(knowledge_fts),c.id LIMIT ${fetch}`;
    const rows = this.db.query<{ content: string }, string[]>(sql).all(...args, ...(input.mode === 'direct_read' ? [] : [lexical]));
    return {
      available: true,
      chunks: rows.slice(0, keep).map((row) => row.content.slice(0, 800)),
      truncated: rows.length > keep || rows.some((row) => row.content.length > 800),
    };
  }

  /**
   * #320: the pinned official facts the claim gate may treat as evidence, typed and versioned.
   * The same owner pins as the customer prompt govern: only current, unretired, official
   * versions the owner pinned are returned, so a superseded pin reads as no fact at all and
   * the gate fails closed on it. Retrieval never calls embeddings on this path.
   */
  readCustomerFactEvidence(input: {
    brandId: string;
    sourceVersions: readonly CustomerKnowledgeSource[];
    question: string;
  }): { available: boolean; facts: Array<{ sourceId: string; versionId: string; authority: 'official'; current: true; lastChecked: number; text: string; location: string }> } {
    if (!input.brandId.trim() || !isCustomerKnowledgeSources(input.sourceVersions) || !input.sourceVersions.length) {
      return { available: false, facts: [] };
    }
    const pins = input.sourceVersions.flatMap((pin) => [pin.sourceId, pin.versionId]);
    const selection = `
      FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1
      WHERE s.brand_id=? AND s.retired=0 AND s.authority='official'
        AND (s.source_id,v.version_id) IN (${input.sourceVersions.map(() => '(?,?)').join(',')})
    `;
    const args = [input.brandId, ...pins];
    const active = this.db.query<{ enabled: number }, string[]>(`SELECT 1 AS enabled ${selection} LIMIT 1`).get(...args);
    if (!active) return { available: false, facts: [] };
    const lexical = terms(input.question.slice(0, 1600)).slice(0, 24).filter((term) => term.length >= 2)
      .map((term) => '"' + term.replaceAll('"', '""') + '"').join(' OR ');
    if (!lexical) return { available: true, facts: [] };
    const rows = this.db.query<{ source_id: string; version_id: string; last_checked: number; content: string; location: string }, string[]>(
      `SELECT s.source_id, v.version_id, v.last_checked, substr(c.content,1,801) AS content, c.location AS location
       FROM knowledge_fts JOIN knowledge_chunks c ON knowledge_fts.rowid=c.id
       JOIN brand_source_versions v ON v.version_id=c.version_id AND v.current=1
       JOIN brand_sources s ON s.source_id=v.source_id
       WHERE s.brand_id=? AND s.retired=0 AND s.authority='official'
         AND (s.source_id,v.version_id) IN (${input.sourceVersions.map(() => '(?,?)').join(',')})
         AND knowledge_fts.normalized_content MATCH ?
       ORDER BY bm25(knowledge_fts),c.id LIMIT 12`,
    ).all(...args, lexical);
    return {
      available: true,
      facts: rows.map((row) => ({
        sourceId: row.source_id, versionId: row.version_id, authority: 'official' as const,
        current: true as const, lastChecked: row.last_checked, text: row.content.slice(0, 800),
        // #1078: where in the source this chunk sits, so a verified claim can cite the line.
        location: typeof row.location === 'string' ? row.location.slice(0, 200) : '',
      })),
    };
  }

  /**
   * #1084: the chunks of one source version, for the compile preview. `available` is false when the
   * source or that version is not there; a read that found nothing is not the same as no source.
   */
  readSourceChunks(input: { brandId: string; sourceId: string; versionId: string }): { available: boolean; chunks: Array<{ content: string; location: string }> } {
    if (!input.brandId.trim() || !input.sourceId.trim() || !input.versionId.trim()) return { available: false, chunks: [] };
    const active = this.db.query<{ ok: number }, string[]>(
      `SELECT 1 AS ok FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.version_id=?
       WHERE s.brand_id=? AND s.source_id=? AND s.retired=0 LIMIT 1`,
    ).get(input.versionId, input.brandId, input.sourceId);
    if (!active) return { available: false, chunks: [] };
    const rows = this.db.query<{ content: string; location: string }, string[]>(
      'SELECT content, location FROM knowledge_chunks WHERE source_id=? AND version_id=? ORDER BY id LIMIT 400',
    ).all(input.sourceId, input.versionId);
    return {
      available: true,
      chunks: rows.map((row) => ({ content: row.content, location: typeof row.location === 'string' ? row.location : '' })),
    };
  }

  /** Active-source policy conflicts, never an instruction to silently override an approved policy. */
  listConflicts(brandId:string):SourceConflict[] {
    const rows=this.db.query<{source_id:string;version_id:string;content:string}, [string]>("SELECT s.source_id,v.version_id,c.content FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1 JOIN knowledge_chunks c ON c.version_id=v.version_id WHERE s.brand_id=? AND s.retired=0").all(brandId);
    const policies=new Map<number,Array<{sourceId:string;versionId:string}>>();
    for(const row of rows){
      const text=normalized(row.content);
      const match=text.match(/(?:الارجاع|استرجاع|returns?|refund).{0,90}?(\d{1,3})\s*(?:ايام|يوم|days?)/iu);
      if(!match)continue;
      const days=Number(match[1]);
      let entries=policies.get(days);
      if(!entries){
        entries=[];
        policies.set(days,entries);
      }
      if(!entries.some(x=>x.sourceId===row.source_id))entries.push({sourceId:row.source_id,versionId:row.version_id});
    }
    if(policies.size<2)return [];
    return [{
      field:'returns_days',
      values:[...policies.keys()].toSorted((a,b)=>a-b),
      sourceIds:[...new Set([...policies.values()].flat().map(x=>x.sourceId))],
      versionIds:[...new Set([...policies.values()].flat().map(x=>x.versionId))]
    }];
  }

  listSources(brandId:string): Array<{sourceId:string;type:string;locator:string;authority:SourceAuthority;versionId:string;lastChecked:number}> {
    const rows = this.db.query<RawSourceRow, [string]>('SELECT s.source_id,s.type,s.locator,s.authority,v.version_id,v.last_checked FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1 WHERE s.brand_id=? AND s.retired=0 ORDER BY v.last_checked DESC').all(brandId);
    return rows.map(row=>({sourceId:row.source_id,type:row.type,locator:row.locator,authority:checkedAuthority(row.authority),versionId:row.version_id,lastChecked:row.last_checked}));
  }
  retireSource(brandId:string,sourceId:string) {
    return this.db.query('UPDATE brand_sources SET retired=1 WHERE brand_id=? AND source_id=? AND retired=0').run(brandId,sourceId).changes > 0;
  }
  close(){this.db.close();}
}
