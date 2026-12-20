import type { Database } from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {mkdirSync} from 'node:fs';
import {addColumnIfMissing,migrateOwnedDatabase} from '../persistence/sqlite/migrations';
import type {ReplyDisposition} from './reply-replanning';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

export interface FollowUpInput {
 brandId:string;contactId:string;reason:string;dueAt:number;sourceWorkflowId:string;consentRef?:string;templateRef?:string;
}
export interface FollowUpEvaluation {
 now:number;channel:'meta-cloud'|'baileys';optIn:boolean;templateApproved:boolean;timeZone:string;quietHours:{from:number;to:number};
}
const FOLLOW_UP_STATUSES=['scheduled','attempting','sent','uncertain','cancelled'] as const;
export type FollowUpStatus=typeof FOLLOW_UP_STATUSES[number];
export const isFollowUpStatus=(value:unknown):value is FollowUpStatus=>FOLLOW_UP_STATUSES.some(status=>status===value);
export type FollowUpTrigger=FollowUpInput & {triggerId:string;status:FollowUpStatus;receiptId?:string;decisionReason?:string};
const idFor=(v:FollowUpInput)=>createHash('sha256').update(JSON.stringify([v.brandId,v.contactId,v.reason,v.sourceWorkflowId])).digest('hex');
export class FollowUpContactIdError extends Error {
 constructor(){super('Follow-ups need a directory contact id, not a chat JID');}
}
export class FollowUpOptedOutError extends Error {
 constructor(){super('Contact opted out of proactive engagement');}
}
/** Gap between follow-ups that one "call me later" moves to the same time. */
const RESCHEDULE_SPACING_MS=3_600_000;

/**
 * The first minute after quiet hours end, in the brand's zone: the next time
 * the local clock reads `to`:00. Checked against the zone so a daylight-saving
 * change does not land an hour off.
 */
export function quietHoursEnd(now:number,timeZone:string,to:number):number {
 const target=to%24;
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now));
 const part=(type:string)=>Number(parts.find(p=>p.type===type)?.value??0);
 const hoursAhead=((target-part('hour'))%24+24)%24||24;
 const candidate=now+hoursAhead*3_600_000-part('minute')*60_000-part('second')*1000-(now%1000);
 for(const shift of [0,-3_600_000,3_600_000]){
  if(candidate+shift>now && localHourAt(candidate+shift,timeZone)===target)return candidate+shift;
 }
 return candidate;
}

function localHourAt(at:number,timeZone:string):number {
 return Number(new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at)).find(p=>p.type==='hour')?.value);
}

export class FollowUpStore {
 private db:Database;
 constructor({dbPath=dataFilePath('followups')}:{dbPath?:string}={}) {
  if(dbPath!==':memory:')mkdirSync(dirname(dbPath),{recursive:true});
  this.db=openDatabase(dbPath);
  migrateOwnedDatabase(this.db,'followups',[{version:1,name:'baseline',up:(db)=>{
   db.run('CREATE TABLE IF NOT EXISTS engagement_triggers(trigger_id TEXT PRIMARY KEY,brand_id TEXT NOT NULL,contact_id TEXT NOT NULL,reason TEXT NOT NULL,due_at INTEGER NOT NULL,source_workflow_id TEXT NOT NULL,consent_ref TEXT,template_ref TEXT,status TEXT NOT NULL,receipt_id TEXT,updated_at INTEGER NOT NULL,decision_reason TEXT)');
   addColumnIfMissing(db,'engagement_triggers','decision_reason','decision_reason TEXT');
   db.run('CREATE INDEX IF NOT EXISTS idx_followup_due ON engagement_triggers(status,due_at)');
   db.run('CREATE INDEX IF NOT EXISTS idx_followup_brand_recent ON engagement_triggers(brand_id,updated_at)');
   db.run('CREATE TABLE IF NOT EXISTS engagement_optouts(brand_id TEXT NOT NULL,contact_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(brand_id,contact_id))');
  }},{version:2,name:'optout_phrase',up:(db)=>{
   // Which words opted the contact out, for the audit trail (#291).
   addColumnIfMissing(db,'engagement_optouts','matched_phrase','matched_phrase TEXT');
  }}]);
  // Older sales follow-ups were keyed by chat JID without consent or template evidence and can never be sent.
  this.db.query("UPDATE engagement_triggers SET status='cancelled',decision_reason='legacy_identity',updated_at=? WHERE status='scheduled' AND instr(contact_id,'@')>0").run(Date.now());
 }
 schedule(input:FollowUpInput):string {
  if(!input.brandId || !input.contactId || !input.reason || !input.sourceWorkflowId || !Number.isFinite(input.dueAt))throw new Error('Invalid followup');
  if(input.contactId.includes('@'))throw new FollowUpContactIdError();
  const id=idFor(input);
  // Serialize opt-out checks and new schedules against competing SQLite writers.
  this.db.transaction(()=>{
   if(this.isOptedOut(input.brandId,input.contactId))throw new FollowUpOptedOutError();
   this.db.query('INSERT OR IGNORE INTO engagement_triggers(trigger_id,brand_id,contact_id,reason,due_at,source_workflow_id,consent_ref,template_ref,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,input.brandId,input.contactId,input.reason,input.dueAt,input.sourceWorkflowId,input.consentRef??null,input.templateRef??null,'scheduled',Date.now());
  }).immediate();
  return id;
 }
 get(id:string):FollowUpTrigger|null {
  const row=this.db.query<Record<string, unknown>, [string]>(
   'SELECT trigger_id,brand_id,contact_id,reason,due_at,source_workflow_id,consent_ref,template_ref,status,receipt_id,decision_reason FROM engagement_triggers WHERE trigger_id=? LIMIT 1'
  ).get(id);
  if (!row) return null;
  const { trigger_id, brand_id, contact_id, reason, due_at, source_workflow_id,
   consent_ref, template_ref, status, receipt_id, decision_reason } = row;
  if (typeof trigger_id !== 'string' || typeof brand_id !== 'string' || typeof contact_id !== 'string' ||
   typeof reason !== 'string' || typeof due_at !== 'number' || !Number.isFinite(due_at) ||
   typeof source_workflow_id !== 'string' ||
   (consent_ref !== null && typeof consent_ref !== 'string') ||
   (template_ref !== null && typeof template_ref !== 'string') ||
   (receipt_id !== null && typeof receipt_id !== 'string') ||
   (decision_reason !== null && typeof decision_reason !== 'string') ||
   !isFollowUpStatus(status)) {
   return null;
  }
  return {
   triggerId:trigger_id,brandId:brand_id,contactId:contact_id,reason,dueAt:due_at,
   sourceWorkflowId:source_workflow_id,consentRef:consent_ref??undefined,templateRef:template_ref??undefined,
   status,receiptId:receipt_id??undefined,decisionReason:decision_reason??undefined
  };
 }
 /** The trigger a workflow scheduled, if any (#461 legacy reminder backfill). */
 getByWorkflow(brandId:string,sourceWorkflowId:string):FollowUpTrigger|null {
  const row=this.db.query<{trigger_id:string}, [string,string]>(
   'SELECT trigger_id FROM engagement_triggers WHERE brand_id=? AND source_workflow_id=? ORDER BY updated_at DESC,rowid DESC LIMIT 1'
  ).get(brandId,sourceWorkflowId);
  return row?this.get(row.trigger_id):null;
 }
 /** A brand's follow-ups, most recently changed first, so the owner can see what happened to each. */
 page(brandId:string,{status,offset,limit}:{status?:FollowUpStatus;offset:number;limit:number}) {
  const where=status?'brand_id=? AND status=?':'brand_id=?';
  const args=status?[brandId,status]:[brandId];
  const total=this.db.query<{n:number},string[]>(`SELECT COUNT(*) AS n FROM engagement_triggers WHERE ${where}`).get(...args)?.n??0;
  const items=this.db.query<{trigger_id:string},(string|number)[]>(`SELECT trigger_id FROM engagement_triggers WHERE ${where} ORDER BY updated_at DESC,rowid DESC LIMIT ? OFFSET ?`)
   .all(...args,limit,offset).map(row=>this.get(row.trigger_id)).filter((row):row is FollowUpTrigger=>row!==null);
  return {items,total,nextOffset:offset+limit<total?offset+limit:null};
 }
 /** A bounded due scan; dispatch still owns the atomic status claim. */
 listDue(now:number,limit=25):FollowUpTrigger[] {
  if(!Number.isFinite(now)||!Number.isSafeInteger(limit)||limit<1)throw new Error('Invalid due-scan parameters');
  const ids=this.db.query<{trigger_id:string}, [number, number]>("SELECT trigger_id FROM engagement_triggers WHERE status='scheduled' AND due_at<=? ORDER BY due_at ASC,trigger_id ASC LIMIT ?")
   .all(now,Math.min(limit,100));
  return ids.map(row=>this.get(row.trigger_id)).filter((row):row is FollowUpTrigger=>row!==null);
 }
 /** Attempts from an earlier process are read-only reconciliation candidates. */
 listUnresolved(limit=25):FollowUpTrigger[] {
  if(!Number.isSafeInteger(limit)||limit<1)throw new Error('Invalid reconciliation limit');
  const ids=this.db.query<{trigger_id:string}, [number]>("SELECT trigger_id FROM engagement_triggers WHERE status IN ('attempting','uncertain') ORDER BY due_at ASC,trigger_id ASC LIMIT ?")
   .all(Math.min(limit,100));
  return ids.map(row=>this.get(row.trigger_id)).filter((row):row is FollowUpTrigger=>row!==null);
 }
 /** Permanent denial is terminal: no repeated skipped events or due-scan starvation. */
 cancel(id:string,reason:string):boolean {
  if(!id||!reason)throw new Error('Invalid cancellation');
  const changed=this.db.query("UPDATE engagement_triggers SET status='cancelled',decision_reason=?,updated_at=? WHERE trigger_id=? AND status='scheduled'").run(reason,Date.now(),id);
  return changed.changes===1;
 }
 /** Move a temporary deferral out of the due queue; revalidate eligibility later. */
 deferUntil(id:string,nextDueAt:number,reason:string):boolean {
  if(!Number.isSafeInteger(nextDueAt)||!reason)throw new Error('Invalid deferral');
  // A follow-up the customer asked for keeps that mark, so a later plain reply still leaves it alone.
  const changed=this.db.query("UPDATE engagement_triggers SET due_at=?,decision_reason=CASE WHEN decision_reason LIKE 'reschedule:%' THEN decision_reason ELSE ? END,updated_at=? WHERE trigger_id=? AND status='scheduled' AND due_at<?")
   .run(nextDueAt,reason,Date.now(),id,nextDueAt);
  return changed.changes===1;
 }
 /** External intent acceptance is evidence only; no transport is called here. */
 reconcileFailed(id:string,reason:'template_policy_denied'|'recipient_binding_changed'):boolean {
  const changed=this.db.query("UPDATE engagement_triggers SET status='cancelled',decision_reason=?,updated_at=? WHERE trigger_id=? AND status IN ('attempting','uncertain')")
   .run(reason,Date.now(),id);
  return changed.changes===1;
 }
 reconcileAccepted(id:string,receiptId:string):boolean {
  if(typeof receiptId!=='string'||!receiptId.trim()||receiptId.length>512)throw new Error('Invalid provider receipt');
  const result=this.db.query("UPDATE engagement_triggers SET status='sent',receipt_id=?,updated_at=? WHERE trigger_id=? AND status IN ('attempting','uncertain')")
   .run(receiptId,Date.now(),id);
  return result.changes===1;
 }
 isOptedOut(brandId:string,contactId:string):boolean {
  return this.db.query('SELECT 1 FROM engagement_optouts WHERE brand_id=? AND contact_id=? LIMIT 1').get(brandId,contactId)!==null;
 }
 /** The words that opted the contact out, when a message did. */
 optOutPhrase(brandId:string,contactId:string):string|undefined {
  const row=this.db.query<{matched_phrase:string|null},[string,string]>('SELECT matched_phrase FROM engagement_optouts WHERE brand_id=? AND contact_id=? LIMIT 1').get(brandId,contactId);
  return row?.matched_phrase??undefined;
 }
 /** Every id given (a chat JID and its directory contact, say) is opted out together or not at all. */
 optOut(brandId:string,...contactIds:string[]):string[] {
  return this.optOutWithPhrase(brandId,contactIds,null);
 }
 private optOutWithPhrase(brandId:string,contactIds:readonly string[],phrase:string|null):string[] {
  const ids: string[] = [];
  this.db.transaction(()=>{
   for(const contactId of contactIds){
    this.db.query('INSERT OR IGNORE INTO engagement_optouts(brand_id,contact_id,created_at,matched_phrase) VALUES(?,?,?,?)').run(brandId,contactId,Date.now(),phrase);
    const rows=this.db.query<{trigger_id:string}, [number, string, string]>("UPDATE engagement_triggers SET status='cancelled',decision_reason='opted_out',updated_at=? WHERE brand_id=? AND contact_id=? AND status='scheduled' RETURNING trigger_id")
     .all(Date.now(),brandId,contactId);
    ids.push(...rows.map(row=>row.trigger_id));
   }
  }).immediate();
  return ids;
 }
 onCustomerReply(brandId:string,contactId:string):string[] {
  return this.applyReplyDisposition(brandId,contactId,{kind:'keep_cancelled',reason:'customer_replied'});
 }
 /**
  * Every follow-up still planned for the contact gets the reply's one recorded
  * disposition, in one transaction. A reschedule keeps the trigger id and its
  * workflow, so the due-time checks still run when it comes due.
  */
 applyReplyDisposition(brandId:string,contactId:string,disposition:ReplyDisposition):string[] {
  if(disposition.kind==='opt_out')return this.optOutWithPhrase(brandId,[contactId],disposition.phrase);
  const now=Date.now();
  if(disposition.kind==='reschedule'){
   if(!Number.isSafeInteger(disposition.dueAt))throw new Error('Invalid reschedule');
   const {dueAt}=disposition;
   const reason=`reschedule:${disposition.reason}`;
   const ids:string[]=[];
   this.db.transaction(()=>{
    const planned=this.db.query<{trigger_id:string;due_at:number},[string,string]>("SELECT trigger_id,due_at FROM engagement_triggers WHERE brand_id=? AND contact_id=? AND status='scheduled' ORDER BY due_at ASC,trigger_id ASC")
     .all(brandId,contactId);
    // A reply never pulls a follow-up forward; the ones it moves go an hour apart, soonest first.
    for(const row of planned){
     if(row.due_at>=dueAt)continue;
     this.db.query('UPDATE engagement_triggers SET due_at=?,decision_reason=?,updated_at=? WHERE trigger_id=?')
      .run(dueAt+ids.length*RESCHEDULE_SPACING_MS,reason,now,row.trigger_id);
     ids.push(row.trigger_id);
    }
   }).immediate();
   return ids;
  }
  const reason=disposition.kind==='withdraw'?`withdraw:${disposition.reason}`:disposition.reason;
  // A plain reply leaves alone what the customer asked to be contacted about later.
  const keepAsked=disposition.kind==='keep_cancelled'?" AND (decision_reason IS NULL OR decision_reason NOT LIKE 'reschedule:%')":'';
  const rows=this.db.query<{trigger_id:string},[string,number,string,string]>(`UPDATE engagement_triggers SET status='cancelled',decision_reason=?,updated_at=? WHERE brand_id=? AND contact_id=? AND status='scheduled'${keepAsked} RETURNING trigger_id`)
   .all(reason,now,brandId,contactId);
  return rows.map(row=>row.trigger_id);
 }
 evaluate(id:string,ctx:FollowUpEvaluation):{decision:'send'|'skip'|'defer';reason:string;until?:number} {
  const followup=this.get(id);
  if(!followup)return {decision:'skip',reason:'not_found'};
  if(followup.status!=='scheduled')return {decision:'skip',reason:followup.status};
  if(this.isOptedOut(followup.brandId,followup.contactId))return {decision:'skip',reason:'opted_out'};
  if(!ctx.optIn || !followup.consentRef)return {decision:'skip',reason:'missing_consent'};
  if(ctx.channel!=='meta-cloud')return {decision:'skip',reason:'unsupported_channel'};
  if(!ctx.templateApproved || !followup.templateRef)return {decision:'skip',reason:'no_approved_template'};
  if(ctx.now<followup.dueAt)return {decision:'defer',reason:'not_due'};
  if(!Number.isInteger(ctx.quietHours.from)||!Number.isInteger(ctx.quietHours.to)||ctx.quietHours.from<0||ctx.quietHours.from>24||ctx.quietHours.to<0||ctx.quietHours.to>24)throw new Error('Invalid quiet hours');
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:ctx.timeZone,hour:'2-digit',hourCycle:'h23'}).formatToParts(new Date(ctx.now));
  const hour=Number(parts.find(p=>p.type==='hour')?.value);
  const {from,to}=ctx.quietHours;
  const quiet=from<to?(hour>=from && hour<to):from>to?(hour>=from || hour<to):false;
  if(quiet)return {decision:'defer',reason:'quiet_hours',until:quietHoursEnd(ctx.now,ctx.timeZone,to)};
  return {decision:'send',reason:'eligible'};
 }
 async dispatch(id:string,ctx:FollowUpEvaluation,sender:(trigger:FollowUpTrigger)=>Promise<string>):Promise<{status:'sent'|'uncertain'|'skipped'|'deferred';reason?:string;receiptId?:string;until?:number}> {
  const current=this.get(id);
  if(current?.status==='sent')return {status:'sent',receiptId:current.receiptId};
  if(current?.status==='attempting'||current?.status==='uncertain')return {status:'uncertain',reason:'reconciliation_required'};
  const decision=this.evaluate(id,ctx);
  if(decision.decision!=='send')return {status:decision.decision==='defer'?'deferred':'skipped',reason:decision.reason,until:decision.until};
  const claim=this.db.query("UPDATE engagement_triggers SET status='attempting',updated_at=? WHERE trigger_id=? AND status='scheduled'").run(Date.now(),id);
  if(claim.changes!==1)return {status:'uncertain',reason:'concurrent_or_previous_attempt'};
  try{
   const claimed = this.get(id);
   if (!claimed) throw new Error('Claimed follow-up trigger not found');
   const receipt=await sender(claimed);
   if(!receipt)throw new Error('Missing provider receipt');
   this.db.query("UPDATE engagement_triggers SET status='sent',receipt_id=?,updated_at=? WHERE trigger_id=? AND status='attempting'").run(receipt,Date.now(),id);
   return {status:'sent',receiptId:receipt};
  }catch{
   const changed=this.db.query("UPDATE engagement_triggers SET status='uncertain',updated_at=? WHERE trigger_id=? AND status='attempting'").run(Date.now(),id);
   if(changed.changes===0 && this.get(id)?.status==='cancelled'){
    return {status:'skipped',reason:this.get(id)?.decisionReason??'template_policy_denied'};
   }
   return {status:'uncertain',reason:'provider_outcome_unknown'};
  }
 }
 close(){this.db.close()}
}
