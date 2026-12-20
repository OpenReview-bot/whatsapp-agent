import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ChatMessage } from '../domain/types';
import type { ModeratorAgent } from '../ai/moderator-agent';
import { isMassActionScope, PLANNER_DRAFT_SERVER, type BoundedPlanner, type PlannerGoal, type PlannerOutcome } from './bounded-planner';
import type { ToolRegistry } from './tools';
import type { AgentDraft } from '../domain/types';
import type { MemoryStore } from '../domain/memory-store';
import { logEvent } from '../observability/safe-log';

export { isMassActionScope };
import {ConversationQueueError} from './conversation-coordinator';
import { migrateOwnedDatabase } from '../persistence/sqlite/migrations';
import { openDatabase } from '../persistence/sqlite/datastore';
import { dataFilePath } from '../persistence/sqlite/data-files';

type DecisionResult = Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;
type Env = Readonly<Record<string,string|undefined>>;
export interface InboundPlannerPolicy {
  brandId:string;
  allowedScopes:string[];
  allowWrites:boolean;
  maxSteps:number;
}

/**
 * Explicit owner settings, never parsed from inbound WhatsApp content.
 * The brand must be selected in both the agent instance and owner env.
 */
export function resolveInboundPlannerPolicy({env,brandId}:{env:Env;brandId?:string}):InboundPlannerPolicy|null {
  if(env.AGENT_PLANNER_INBOUND!=='1' || !brandId || !/^[A-Za-z0-9_-]{1,64}$/.test(brandId) ||
     env.AGENT_PLANNER_BRAND_ID!==brandId) return null;
  const value=env.AGENT_PLANNER_ALLOWED_SCOPES;
  if(!value || value.length>2048)return null;
  const scopes=value.split(',').map(scope=>scope.trim());
  const scopePattern=/^[A-Za-z][A-Za-z0-9_-]{0,63}:[A-Za-z][A-Za-z0-9_-]{0,63}$/;
  // #447: the customer lane's scope allowlist excludes mass-action scopes
  // (broadcast:write-class) outright; one such scope disables the lane.
  if(!scopes.length||scopes.length>32||scopes.some(scope=>!scopePattern.test(scope)||isMassActionScope(scope))||
     new Set(scopes).size!==scopes.length)return null;
  const rawSteps=env.AGENT_PLANNER_MAX_STEPS;
  if(rawSteps!==undefined && !/^[1-8]$/.test(rawSteps))return null;
  return {brandId,allowedScopes:scopes,allowWrites:env.AGENT_PLANNER_ALLOW_WRITES==='1',maxSteps:rawSteps?Number(rawSteps):5};
}

const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
/** Only one narrow, non-sensitive question can be sent without provider evidence. */
function safeClarification(value:string):boolean {
  const question=value.trim();
  if(question.length<3||question.length>260||!/[?؟]$/.test(question))return false;
  if((question.match(/[?؟]/g)??[]).length!==1)return false;
  return !/(password|passcode|otp|pin|cvv|secret|token|verification code|كلمة\s*(?:ال)?سر|رمز\s*(?:التحقق|التأكيد)|بطاقة)/iu.test(question);
}

export class InboundPlanner {
  private readonly db:Database;
  constructor(private readonly deps:{
    planner:Pick<BoundedPlanner,'run'>;
    registry:Pick<ToolRegistry,'list'>;
    policy:InboundPlannerPolicy;
    dbPath:string;
    /** #447: owner preview surface for held customer-lane writes. Absent = writes stay held, never executed. */
    drafts?:Pick<MemoryStore,'saveDraft'>;
  }){
    if(deps.dbPath!==':memory:')mkdirSync(dirname(deps.dbPath),{recursive:true});
    this.db=openDatabase(deps.dbPath);
    migrateOwnedDatabase(this.db, 'agent.inbound_planner', [{ version: 1, name: 'baseline', up: (db) => {
      db.run(`CREATE TABLE IF NOT EXISTS inbound_planner_turns (
        brand_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL, state TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(brand_id,chat_id,message_id)
      )`);
    } }]);
  }

  /** Returns null for normal moderator fallback, or a concrete autopilot decision. */
  async process(message:ChatMessage):Promise<DecisionResult|null>{
    const {policy,registry,planner}=this.deps;
    // #447: re-validate at turn time so a directly constructed policy cannot
    // smuggle a mass-action scope past resolveInboundPlannerPolicy.
    if(policy.allowedScopes.some(scope=>isMassActionScope(scope)))return null;
    if(!message.id?.trim()||message.id.length>256||!message.chatId?.trim()||
       message.chatId.length>256||!message.text?.trim()||message.text.length>2000||
       message.isFromMe||message.type!=='text'||message.chatId.endsWith('@g.us'))return null;

    // Evaluate registered capabilities anew on each turn; dynamic connectors can join later.
    const connected=registry.list(policy.brandId);
    const available=new Set(connected.map(tool=>tool.scope));
    if(policy.allowedScopes.some(scope=>!available.has(scope)))return null;
    // #439: only reads proven chat-scoped or public-catalog can serve a customer turn.
    const callable=connected.some(tool=>policy.allowedScopes.includes(tool.scope)&&
      ((tool.kind==='read'&&(tool.customerLane==='chat_scoped'||tool.customerLane==='public_catalog'))||(tool.kind==='write'&&policy.allowWrites)));
    if(!callable)return null;

    const workflowId='wa-'+digest(JSON.stringify([policy.brandId,message.chatId,message.id]));
    const claimed=this.db.transaction(()=>{
      const now=Date.now();
      const result=this.db.query(`INSERT OR IGNORE INTO inbound_planner_turns
        (brand_id,chat_id,message_id,workflow_id,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).run(policy.brandId,message.chatId,message.id,workflowId,'processing',now,now);
      return result.changes===1;
    })();
    if(!claimed)return this.ignore('Previously received WhatsApp message; replay suppressed');

    const setState=(state:string)=>this.db.query(`UPDATE inbound_planner_turns
      SET state=?,updated_at=? WHERE brand_id=? AND chat_id=? AND message_id=?`)
      .run(state,Date.now(),policy.brandId,message.chatId,message.id);
    let outcome:PlannerOutcome;
    try{
      const goal:PlannerGoal={
        brandId:policy.brandId,contactId:message.chatId,goal:message.text,
        workflowId,allowedScopes:[...policy.allowedScopes],
        allowWrites:policy.allowWrites,maxSteps:policy.maxSteps,
        // #439/#447: inbound customer text always runs with customer-lane restrictions.
        lane:'customer'
      };
      outcome=await planner.run(goal);
    }catch(err){
      setState('failed_recoverable');
      if(err instanceof ConversationQueueError){
        // The planner lane for this contact is saturated: fail closed. A
        // moderator fallback here would process the conversation next to the
        // still-active planner predecessor (WA-002); the durable intake
        // ledger (WA-005) re-drives the turn when the lane drains.
        return {decision:{action:'ignore',intent:'planner_lane_busy',
          reasoning:'Planner lane busy; turn rejected closed',confidence:1,
          simulatedDelayMs:0},shouldSendImmediately:false};
      }
      return null;
    }

    setState(outcome.status);
    // #447 preview_approve: the plan touched an action beyond a plain reply.
    // The write stays unexecuted; the owner previews and approves the draft.
    if(outcome.status==='needs_owner_approval'&&outcome.proposedAction)
      return this.holdForOwnerPreview(message,outcome);
    if(outcome.status==='needs_customer_detail'&&outcome.evidence.length===0&&safeClarification(outcome.reply))
      return this.reply(outcome.reply,'One bounded question needed before any external action');
    if(outcome.status==='waiting_provider'){
      return this.reply(outcome.reply,'Provider state remains unverified; no write retry');
    }
    if(outcome.status!=='completed'||!outcome.reply.trim()||outcome.evidence.length===0)return null;
    // A model assertion alone is never sufficient evidence of a successful external write.
    const receiptsComplete=outcome.evidence.every(item=>item.kind!=='write'||
      (typeof item.providerReceiptId==='string'&&item.providerReceiptId.trim().length>0));
    if(!receiptsComplete)return null;
    // #447 defense in depth: customer-lane writes are held before execution, so
    // write evidence here means the planner contract was bypassed. Gate the
    // reply behind owner preview instead of sending it autopilot.
    if(outcome.evidence.some(item=>item.kind==='write'))
      return this.holdReplyForOwnerPreview(message,outcome);
    return this.reply(outcome.reply,'Verified provider evidence from the brand-scoped planner');
  }
  /**
   * #447: persists the proposed write as an owner draft (preview_approve).
   * Approving the draft executes it through executeApprovedPlannerAction;
   * rejecting it executes nothing. Without a draft surface the write simply
   * stays held — it is never executed to make progress.
   */
  private holdForOwnerPreview(message:ChatMessage,outcome:PlannerOutcome):DecisionResult{
    const action=outcome.proposedAction;
    if(!action)return this.ignore('Planner approval state without a proposed action; held closed');
    const reasoning=`Customer-lane planner proposed write ${action.toolName} (${action.scope}) with args ${JSON.stringify(action.args).slice(0,300)}; owner preview approval required before execution (#447)`;
    const draft:AgentDraft={
      id:`draft_planner_${outcome.workflowId}`,
      chatId:message.chatId,
      incomingMessageId:message.id,
      incomingText:message.text,
      proposedReply:'',
      reasoning,
      confidence:1,
      status:'pending',
      createdAt:Date.now(),
      intent:'planner_write_preview',
      gate:{action:'draft',reason:'planner_preview_required',features:{toolDraft:true,deterministic:true}},
      toolCall:{
        namespacedName:action.toolName,
        serverName:PLANNER_DRAFT_SERVER,
        toolName:action.toolName,
        args:action.args,
        risk:'mutating',
        reason:`${action.scope} · workflow ${outcome.workflowId}`,
        proposedFollowUp:'تم تنفيذ طلبك بنجاح.',
        plannerBrandId:this.deps.policy.brandId,
        plannerWorkflowId:outcome.workflowId,
        plannerScope:action.scope
      }
    };
    let saved=false;
    try{this.deps.drafts?.saveDraft(draft);saved=!!this.deps.drafts;}
    catch{logEvent('warn','planner_preview_draft_save_failed',{workflowId:outcome.workflowId});}
    return {decision:{action:'draft',intent:'planner_write_preview',replyText:'',reasoning,
      confidence:1,simulatedDelayMs:0},shouldSendImmediately:false,...(saved?{draftCreated:draft}:{})};
  }
  private holdReplyForOwnerPreview(message:ChatMessage,outcome:PlannerOutcome):DecisionResult{
    const reasoning='Customer-lane planner returned write evidence outside the preview contract; reply held for owner preview (#447)';
    const draft:AgentDraft={
      id:`draft_planner_reply_${outcome.workflowId}`,
      chatId:message.chatId,
      incomingMessageId:message.id,
      incomingText:message.text,
      proposedReply:outcome.reply,
      reasoning,
      confidence:1,
      status:'pending',
      createdAt:Date.now(),
      intent:'planner_write_preview',
      gate:{action:'draft',reason:'planner_preview_required',features:{deterministic:true}}
    };
    let saved=false;
    try{this.deps.drafts?.saveDraft(draft);saved=!!this.deps.drafts;}
    catch{logEvent('warn','planner_preview_draft_save_failed',{workflowId:outcome.workflowId});}
    return {decision:{action:'draft',intent:'planner_write_preview',replyText:outcome.reply,reasoning,
      confidence:1,simulatedDelayMs:0},shouldSendImmediately:false,...(saved?{draftCreated:draft}:{})};
  }
  close(){this.db.close();}
  private reply(text:string,reasoning:string):DecisionResult{
    return {decision:{action:'reply',intent:'general_faq',replyText:text,reasoning,
      confidence:1,simulatedDelayMs:0,sendAsVoiceNote:false},shouldSendImmediately:true};
  }
  private ignore(reasoning:string):DecisionResult{
    return {decision:{action:'ignore',intent:'duplicate',reasoning,
      confidence:1,simulatedDelayMs:0},shouldSendImmediately:false};
  }
}

/** Integration entrypoint: pass the result as AgentTurnCoordinator({planner: ...}). */
export function createInboundPlanner({planner,registry,dataDir,brandId,env=process.env,memoryStore}:{
  planner?:Pick<BoundedPlanner,'run'>;
  registry:Pick<ToolRegistry,'list'>;
  dataDir:string;
  brandId?:string;
  env?:Env;
  /** #447: owner preview surface for held customer-lane writes. */
  memoryStore?:Pick<MemoryStore,'saveDraft'>;
}):InboundPlanner|undefined {
  const policy=resolveInboundPlannerPolicy({env,brandId});
  if(!planner||!policy)return undefined;
  return new InboundPlanner({planner,registry,policy,
    dbPath:dataFilePath('inboundPlanner',dataDir),
    ...(memoryStore?{drafts:memoryStore}:{})});
}
