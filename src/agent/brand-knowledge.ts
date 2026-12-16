import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { existingDataFilePath } from '../persistence/sqlite/data-files';

export type SourceAuthority = 'official' | 'working' | 'external';
export type SourceType = 'text' | 'faq' | 'csv';
export interface KnowledgeInput {
  brandId: string;
  type: SourceType;
  locator: string;
  content: string;
  authority: SourceAuthority;
  locale?: string;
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

export class BrandKnowledgeStore {
  private db: Database;
  private embed?: EmbeddingProvider;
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
    const lines = input.type==='csv' ? input.content.split(/\r?\n/).filter(Boolean).slice(0,5000) : input.content.match(/[\s\S]{1,1000}/g) ?? [];
    const chunks: Array<{ text: string; location: string; embedding: string | null }> = [];
    const batchSize = 10;
    for (let i = 0; i < lines.length; i += batchSize) {
      const batch = lines.slice(i, i + batchSize);
      const batchChunks = await Promise.all(batch.map(async (text, batchIdx) => {
        const lineIdx = i + batchIdx;
        return {
          text,
          location: input.type === 'csv' ? 'row:' + String(lineIdx + 1) : 'section:' + String(lineIdx + 1),
          embedding: this.embed ? JSON.stringify(await this.embed(text)) : null
        };
      }));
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

  async retrieve(input: {brandId:string; question:string; limit?:number}) : Promise<{evidence:Evidence[]; answerability:'supported'|'insufficient'; semanticEnabled:boolean;lexicalIndex:'fts5'}> {
    if(!input.brandId?.trim() || !input.question?.trim()) return {evidence:[],answerability:'insufficient',semanticEnabled:!!this.embed,lexicalIndex:'fts5'};
    const qterms=terms(input.question);
    const qnormalized=normalized(input.question);
    const qembedding=this.embed ? await this.embed(input.question) : undefined;
    const select='SELECT s.source_id,s.authority,v.version_id,v.last_checked,c.content,c.location,c.embedding_json FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1 JOIN knowledge_chunks c ON c.version_id=v.version_id';
    const lexicalQuery=qterms.map(term=>'"'+term.replaceAll('"', '""')+'"').join(' OR ');
    const rows: RawChunkRow[] = this.embed || !lexicalQuery
      ? this.db.query<RawChunkRow, [string]>(select+' WHERE s.brand_id=? AND s.retired=0 LIMIT 500').all(input.brandId)
      : this.db.query<RawChunkRow, [string, string]>(select+" JOIN knowledge_fts ON knowledge_fts.rowid=c.id WHERE s.brand_id=? AND s.retired=0 AND knowledge_fts.normalized_content MATCH ? ORDER BY bm25(knowledge_fts) LIMIT 500").all(input.brandId,lexicalQuery);
    const hits=rows.map(row=>{
      const text=normalized(row.content);
      const matches=qterms.filter(t=>text.includes(t)).length;
      const phrase=qnormalized.length>=3 && text.includes(qnormalized) ? 1 : 0;
      const wordScore= qterms.length ? matches/qterms.length : 0;
      const semantic=cosine(qembedding,decodeEmbedding(row.embedding_json));
      const score=wordScore*0.65+Math.max(semantic,0)*0.3+phrase*0.2+(row.authority==='official'?0.05:0);
      return {sourceId:row.source_id,versionId:row.version_id,text:row.content,location:row.location,authority:checkedAuthority(row.authority),lastChecked:row.last_checked,score,matched:matches>0 || semantic>=0.65};
    }).filter(hit=>hit.matched).toSorted((a,b)=>b.score-a.score);
    const evidence=hits.slice(0,Math.max(1,Math.min(input.limit ?? 5,30))).map(({matched:_matched,...hit}):Evidence=>hit);
    return {evidence,answerability:evidence.length ? 'supported':'insufficient',semanticEnabled:!!this.embed,lexicalIndex:'fts5'};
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
  /**
   * #455: direct-read access to one document's current version, brand-scoped. Returns the
   * chunks in order with their locations, bounded to maxChars with truncation declared;
   * a retired, foreign-brand, or unknown source is simply not found.
   */
  readDocument(brandId:string,sourceId:string,options:{maxChars?:number}={}):
    | {found:true;sourceId:string;versionId:string;locator:string;type:string;authority:SourceAuthority;lastChecked:number;text:string;truncated:boolean;chunkCount:number}
    | {found:false} {
    const source=this.db.query<RawSourceRow,[string,string]>('SELECT s.source_id,s.type,s.locator,s.authority,v.version_id,v.last_checked FROM brand_sources s JOIN brand_source_versions v ON v.source_id=s.source_id AND v.current=1 WHERE s.brand_id=? AND s.source_id=? AND s.retired=0 LIMIT 1').get(brandId,sourceId);
    if(!source)return {found:false};
    const chunks=this.db.query<{content:string;location:string},[string]>('SELECT content,location FROM knowledge_chunks WHERE version_id=? ORDER BY id ASC LIMIT 5000').all(source.version_id);
    const full=chunks.map(chunk=>'['+chunk.location+']\n'+chunk.content).join('\n\n');
    const maxChars=Math.max(1,Math.min(options.maxChars ?? 12000,100000));
    const truncated=full.length>maxChars;
    return {
      found:true,
      sourceId:source.source_id,
      versionId:source.version_id,
      locator:source.locator,
      type:source.type,
      authority:checkedAuthority(source.authority),
      lastChecked:source.last_checked,
      text:truncated ? full.slice(0,maxChars) : full,
      truncated,
      chunkCount:chunks.length
    };
  }
  retireSource(brandId:string,sourceId:string) {
    return this.db.query('UPDATE brand_sources SET retired=1 WHERE brand_id=? AND source_id=? AND retired=0').run(brandId,sourceId).changes > 0;
  }
  close(){this.db.close();}
}
