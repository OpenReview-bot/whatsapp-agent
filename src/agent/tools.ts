import { isRecord } from '../mcp/records';
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';
import { ActorScopeRefusal, actorRefusal, customerActor, logActorRefusal, type ActorToolAuthMode, type TurnActor } from './turn-actor';

export type ToolResult = {status:'confirmed'|'uncertain';output?:unknown;reason?:string;receiptId?:string};
/**
 * #439: how a read tool may be used in a customer-triggered (customer-lane) turn.
 * - chat_scoped: bound to the current conversation's contact; foreign identifiers are refused.
 * - public_catalog: customer-facing brand data with no contact PII (catalog, prices, stock).
 * - approval: exceeds the current chat; available only behind owner approval, never silent.
 * - excluded: brand-global or internal reads that never reach a customer turn.
 * A read tool with no classification is treated as excluded (fail closed).
 */
export type CustomerLaneReadScope = 'chat_scoped'|'public_catalog'|'approval'|'excluded';
type ToolContext = {brandId:string;workflowId:string;idempotencyKey:string;customerChatId?:string};
export type ToolDefinition<T = unknown> = {
  name:string;
  kind:'read'|'write';
  scope:string;
  description?:string;
  trust?:'official'|'untrusted';
  /** #439: customer-lane classification for read tools; unclassified reads fail closed. */
  customerLane?:CustomerLaneReadScope;
  /**
   * #439: binds a chat_scoped read to the current chat. Returns the input to execute
   * (missing identifiers filled from the chat) or throws to refuse a foreign identifier.
   * Required for chat_scoped reads so the binding cannot be forgotten.
   */
  scopeToChat?:(input:unknown,chatId:string)=>unknown;
  parameters?:ToolObjectSchema;
  /** Optional provider response contract, checked before declaring success. */
  resultSchema?:ToolObjectSchema;
  validate:(value:unknown)=>value is T;
  execute:(input:T,ctx:ToolContext)=>Promise<unknown>;
  reconcile?:(input:T,ctx:ToolContext)=>Promise<unknown>;
};
export interface ToolInvocation {
  brandId:string; toolName:string;workflowId:string;idempotencyKey:string;input:unknown;
  /** #439: set on customer-triggered turns; read tools are scoped to this chat. */
  customerChatId?:string;
  /**
   * #960: who this call acts for, minted by the trusted caller. A customerChatId alone means a
   * customer actor. With neither, the call is a legacy owner-side call and runs as before.
   */
  actor?:TurnActor;
}
export const CUSTOMER_LANE_REFUSAL = 'Customer lane scope refusal';
const FOREIGN_ID_KEYS = new Set(['chatId','chat_id','contactId','contact_id','scopeId','scope_id','recipientChatId','customerChatId']);
/** #439: refuse any read whose arguments name a contact other than the current chat. */
function refuseForeignIdentifiers(value:unknown,chatId:string,depth=0):void {
  if(depth>6 || value===null || typeof value!=='object')return;
  if(Array.isArray(value)){for(const item of value)refuseForeignIdentifiers(item,chatId,depth+1);return;}
  if(!isRecord(value))return;
  for(const [key,entry] of Object.entries(value)){
    if(FOREIGN_ID_KEYS.has(key) && typeof entry==='string' && entry.trim() && entry!==chatId)
      throw new Error(`${CUSTOMER_LANE_REFUSAL}: '${key}' names a different contact`);
    refuseForeignIdentifiers(entry,chatId,depth+1);
  }
}
type RunRecord={brand_id:string;key:string;workflow_id:string;tool_name:string;input_hash:string;status:string;output_json:string|null;created_at:number};
type ToolObjectSchema={type:'OBJECT';properties:Record<string,unknown>;required?:string[]};
type RegisteredTool = Pick<ToolDefinition, 'name'|'kind'|'scope'|'description'|'parameters'|'resultSchema'|'trust'|'customerLane'> & {
  scopeToChat?: (value: unknown, chatId: string) => unknown;
  prepare: (value: unknown, context: ToolContext) => {
    execute: () => Promise<unknown>;
    reconcile?: () => Promise<unknown>;
  };
};
/** Provider manifests are contracts, never permissions conveyed by model text. */
function conforms(value:unknown,schema:unknown,depth=0):boolean {
  if(depth>8 || !isRecord(schema))return false;
  if(schema.enum && (!Array.isArray(schema.enum)||!schema.enum.some(item=>Object.is(item,value))))return false;
  switch(schema.type) {
    case 'STRING': return typeof value==='string';
    case 'NUMBER': return typeof value==='number' && Number.isFinite(value);
    case 'INTEGER': return typeof value==='number' && Number.isSafeInteger(value);
    case 'BOOLEAN': return typeof value==='boolean';
    case 'ARRAY': return Array.isArray(value) && schema.items!==undefined && value.length<=100 &&
      value.every(item=>conforms(item,schema.items,depth+1));
    case 'OBJECT': {
      if(!isRecord(value))return false;
      const props = schema.properties;
      const additional = schema.additionalProperties;
      const hasProps = isRecord(props);
      const hasAdditional = isRecord(additional);
      if(!hasProps && !hasAdditional)return false;
      const keys=Object.keys(value);
      if(keys.length>100)return false;
      if(!hasAdditional && keys.some(key=>!hasProps || !Object.hasOwn(props,key)))return false;
      const required=schema.required??[];
      if(!Array.isArray(required)||required.some(key=>typeof key!=='string'||!Object.hasOwn(value,key)))return false;
      return keys.every(key=>hasProps && Object.hasOwn(props,key)
        ? conforms(value[key],props[key],depth+1)
        : conforms(value[key],additional,depth+1));
    }
    default: return false;
  }
}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export class ActionJournal {
  private db:Database;
  constructor({dbPath=dataFilePath('actions')}:{dbPath?:string}={}) {
    if (dbPath!==':memory:') mkdirSync(dirname(dbPath),{recursive:true});
    this.db=openDatabase(dbPath);
    migrateOwnedDatabase(this.db, 'agent.actions', [{ version: 1, name: 'baseline', up: (db) => {
      db.run('CREATE TABLE IF NOT EXISTS agent_workflows (workflow_id TEXT PRIMARY KEY,brand_id TEXT NOT NULL,contact_id TEXT NOT NULL,goal TEXT NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)');
      db.run('CREATE TABLE IF NOT EXISTS agent_tool_runs (brand_id TEXT NOT NULL,key TEXT NOT NULL,workflow_id TEXT NOT NULL,tool_name TEXT NOT NULL,input_hash TEXT NOT NULL,status TEXT NOT NULL,output_json TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(brand_id,key))');
      db.run('CREATE INDEX IF NOT EXISTS idx_tool_runs_workflow ON agent_tool_runs(workflow_id,brand_id)');
    } }]);
  }
  createWorkflow({brandId,contactId,goal,workflowId=randomUUID()}:{brandId:string;contactId:string;goal:string;workflowId?:string}) {
    if(!brandId?.trim()||!contactId?.trim()||!goal?.trim()||!workflowId?.trim())throw new Error('Invalid workflow identity');
    const run=this.db.transaction(()=>{
      this.db.query('INSERT OR IGNORE INTO agent_workflows(workflow_id,brand_id,contact_id,goal,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(workflowId,brandId,contactId,goal,'received',Date.now(),Date.now());
      const original=this.db.query<{brand_id:string;contact_id:string;goal:string}, [string]>('SELECT brand_id,contact_id,goal FROM agent_workflows WHERE workflow_id=? LIMIT 1').get(workflowId);
      if(!original||original.brand_id!==brandId||original.contact_id!==contactId||original.goal!==goal)
        throw new Error('Workflow identity conflict');
      return workflowId;
    });
    return run();
  }
  workflowContact(brandId:string,workflowId:string):string|undefined {
    return this.db.query<{contact_id:string}, [string, string]>('SELECT contact_id FROM agent_workflows WHERE brand_id=? AND workflow_id=? LIMIT 1').get(brandId,workflowId)?.contact_id;
  }
  updateWorkflow(brandId:string,workflowId:string,state:string) {
    this.db.query('UPDATE agent_workflows SET state=?,updated_at=? WHERE brand_id=? AND workflow_id=?').run(state,Date.now(),brandId,workflowId);
  }
  getRun(brandId:string,key:string):RunRecord|null {
    return this.db.query<RunRecord, [string, string]>('SELECT brand_id,key,workflow_id,tool_name,input_hash,status,output_json,created_at FROM agent_tool_runs WHERE brand_id=? AND key=? LIMIT 1').get(brandId,key);
  }
  begin(input:ToolInvocation):{isNew:boolean;row:RunRecord} {
    const inputHash=hash(JSON.stringify({toolName:input.toolName,input:input.input}));
    const transaction=this.db.transaction(()=>{
      const result=this.db.query('INSERT OR IGNORE INTO agent_tool_runs(brand_id,key,workflow_id,tool_name,input_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(input.brandId,input.idempotencyKey,input.workflowId,input.toolName,inputHash,'attempting',Date.now(),Date.now());
      const row=this.getRun(input.brandId,input.idempotencyKey);
      if(!row) throw new Error('Failed to load tool run');
      if(row.workflow_id!==input.workflowId || row.tool_name!==input.toolName || row.input_hash!==inputHash) throw new Error('Idempotency key conflict');
      return {isNew:result.changes===1,row};
    });
    // Atomic across competing processes sharing the SQLite database.
    return transaction();
  }
  finish(brandId:string,key:string,status:'confirmed'|'uncertain',output?:unknown) {
    this.db.query('UPDATE agent_tool_runs SET status=?,output_json=?,updated_at=? WHERE brand_id=? AND key=?').run(status,output===undefined?null:JSON.stringify(output),Date.now(),brandId,key);
  }
  close(){this.db.close();}
}
export class ToolRegistry {
  private tools=new Map<string,Map<string,RegisteredTool>>();
  constructor(private readonly journal:ActionJournal,private readonly actorAuth:ActorToolAuthMode='report'){}
  register<T>(brandId:string,tool:ToolDefinition<T>) {
    if(!brandId || !tool.name || !tool.scope || !['read','write'].includes(tool.kind)) throw new Error('Invalid tool declaration');
    // #439: a chat_scoped read without its binder could not be scoped, so it cannot register.
    if(tool.kind==='read' && tool.customerLane==='chat_scoped' && typeof tool.scopeToChat!=='function')
      throw new Error('Invalid tool declaration: chat_scoped reads require scopeToChat');
    if(tool.customerLane!==undefined && !['chat_scoped','public_catalog','approval','excluded'].includes(tool.customerLane))
      throw new Error('Invalid tool declaration: unknown customerLane classification');
    let tools=this.tools.get(brandId);
    if(!tools){tools=new Map();this.tools.set(brandId,tools);}
    tools.set(tool.name,{
      name:tool.name,kind:tool.kind,scope:tool.scope,description:tool.description,
      trust:tool.trust,
      parameters:tool.parameters,resultSchema:tool.resultSchema,customerLane:tool.customerLane,
      scopeToChat:tool.scopeToChat,
      prepare:(input,context)=>{
        if(!tool.validate(input)) throw new Error('Invalid tool arguments');
        const reconcile=tool.reconcile?.bind(tool);
        return {
          execute:()=>tool.execute(input,context),
          reconcile:reconcile && (()=>reconcile(input,context))
        };
      }
    });
  }
  brands():string[] {
    return [...this.tools.keys()];
  }
  list(brandId:string):Array<{name:string;kind:'read'|'write';scope:string;customerLane?:CustomerLaneReadScope}> {
    return [...(this.tools.get(brandId)?.values() ?? [])].map(({name,kind,scope,customerLane})=>({name,kind,scope,customerLane}));
  }
  listManifests(brandId:string):Array<{name:string;kind:'read'|'write';scope:string;description:string;parameters?:ToolDefinition['parameters'];trust?:'official'|'untrusted';customerLane?:CustomerLaneReadScope}> {
    return [...(this.tools.get(brandId)?.values() ?? [])].map(({name,kind,scope,description,parameters,trust,customerLane})=>({name,kind,scope,description:description??name,parameters,trust,customerLane}));
  }
  /**
   * #439: the customer-lane read gate, enforced at execution time so a manifest
   * bypass cannot reach brand-global data. Returns the input to execute.
   */
  private scopeCustomerLaneRead(tool:RegisteredTool,input:unknown,customerChatId:string):unknown {
    const classification=tool.customerLane ?? 'excluded';
    if(classification==='excluded')
      throw new Error(`${CUSTOMER_LANE_REFUSAL}: read tool '${tool.name}' is not available in the customer lane`);
    if(classification==='approval')
      throw new Error(`${CUSTOMER_LANE_REFUSAL}: read tool '${tool.name}' requires owner approval in the customer lane`);
    refuseForeignIdentifiers(input,customerChatId);
    if(classification==='chat_scoped'){
      if(!tool.scopeToChat) throw new Error(`${CUSTOMER_LANE_REFUSAL}: read tool '${tool.name}' has no chat binding`);
      return tool.scopeToChat(input,customerChatId);
    }
    return input;
  }
  /** #960: the actor gate, before any read scoping or write claim. */
  private checkActor(tool:RegisteredTool,invocation:ToolInvocation):void {
    if(this.actorAuth==='off')return;
    const actor=invocation.actor ?? (invocation.customerChatId ? customerActor(invocation.customerChatId) : undefined);
    if(!actor)return;
    const code=actorRefusal(actor,tool,invocation.customerChatId);
    if(!code)return;
    logActorRefusal(this.actorAuth,actor,tool.name,code);
    if(this.actorAuth==='enforce')throw new ActorScopeRefusal(code,tool.name);
  }
  async run(invocation:ToolInvocation):Promise<ToolResult> {
    const tool=this.tools.get(invocation.brandId)?.get(invocation.toolName);
    if(!tool) throw new Error('Tool not authorized for brand');
    if(tool.parameters && !conforms(invocation.input,tool.parameters)) throw new Error('Invalid tool manifest arguments');
    this.checkActor(tool,invocation);
    // #439: customer-triggered turns scope every read to the current chat before execution.
    const input=invocation.customerChatId && tool.kind==='read'
      ? this.scopeCustomerLaneRead(tool,invocation.input,invocation.customerChatId)
      : invocation.input;
    const context={brandId:invocation.brandId,workflowId:invocation.workflowId,idempotencyKey:invocation.idempotencyKey,customerChatId:invocation.customerChatId};
    const prepared=tool.prepare(input,context);
    if(tool.kind==='read') {
      const output=await prepared.execute();
      if(tool.resultSchema && !conforms(output,tool.resultSchema)) throw new Error('Provider result violates tool manifest');
      return {status:'confirmed',output};
    }
    if(!invocation.idempotencyKey?.trim()) throw new Error('Write requires idempotency key');
    const claim=this.journal.begin(invocation);
    if(!claim.isNew){
      if(claim.row.status==='confirmed') return {status:'confirmed',output:claim.row.output_json ? JSON.parse(claim.row.output_json):undefined};
      if(prepared.reconcile){
        try {
          const reconciled=await prepared.reconcile();
          if(reconciled!==null && reconciled!==undefined) {
            if(tool.resultSchema && !conforms(reconciled,tool.resultSchema)) throw new Error('Provider reconciliation result violates tool manifest');
            this.journal.finish(invocation.brandId,invocation.idempotencyKey,'confirmed',reconciled);
            return {status:'confirmed',output:reconciled};
          }
        } catch { /* a failed reconciliation is never a reason to repeat a write */ }
      }
      this.journal.finish(invocation.brandId,invocation.idempotencyKey,'uncertain');
      return {status:'uncertain',reason:'Await provider reconciliation; write was not retried'};
    }
    try{
      const output=await prepared.execute();
      if(tool.resultSchema && !conforms(output,tool.resultSchema)) throw new Error('Provider result violates tool manifest');
      this.journal.finish(invocation.brandId,invocation.idempotencyKey,'confirmed',output);
      return {status:'confirmed',output};
    } catch {
      this.journal.finish(invocation.brandId,invocation.idempotencyKey,'uncertain');
      return {status:'uncertain',reason:'Provider outcome unknown; do not retry automatically'};
    }
  }
}
