import { describeError } from '../observability/safe-log';
import { automationSignalFromLegacy, planStandDown } from './automation-standdown';
import { countAutopilotSinceReset, planReplyCapHold, REPLY_CAP_LEDGER_WINDOW_MS, type ReplyCapFacts } from './reply-cap';
import type {AgentDecision, AgentDraft, AutomationTurnSignal, ChatMessage} from '../domain/types';
import type {ModeratorAgent} from '../ai/moderator-agent';
import type {MemoryStore} from '../domain/memory-store';
import type {AutonomousOperator} from './autonomous-operator';
import type {InboundPlanner} from './inbound-planner';
import type {JevRouteRequest, RoutingDecision} from '../ai/model-router';
import type {SalesAgent} from '../sales/sales-agent';
import type {CeoCommandHandler} from './team-coordinator/executive/ceo-command-handler';
import {ConversationQueueError, ExecutionQueue} from './execution-queue';
import {hashChatId, logEvent} from '../observability/safe-log';

type DecisionResult=Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;
type CoordinatorDependencies={
  moderator:Pick<ModeratorAgent,'processInboundMessage'>;
  /** saveDraft keeps a held reply for the owner; without it a held reply is only dropped. */
  memory:Pick<MemoryStore,'getChat'>&Partial<Pick<MemoryStore,'saveDraft'|'getDraft'|'setDraftHold'|'expireHeldDraftsForChat'>>
  /** #416: only the per-chat ledger read the cap needs, so a stub is enough in tests. */
  &Partial<{getSendLedger:()=>{recentNetworkStarts:(chatId:string,sinceMs:number)=>ReadonlyArray<{intent:{sourceKind:string;createdAt:number}}>}}>;
  /** #416: owner setting, 0 or absent turns the cap off, which is the default. */
  autopilotReplyCap?:number;
  operator:Pick<AutonomousOperator,'resolve'>;
  /** Explicit owner opt-in supplied by createInboundPlanner. */
  planner?:Pick<InboundPlanner,'process'>;
  salesAgent?:Pick<SalesAgent,'shouldHandleTurn'|'handleTurn'>;
  ceoCommand?:Pick<CeoCommandHandler,'tryHandle'>;
  brandId?:string;
  enabled:boolean;
  router?:(input:JevRouteRequest)=>Promise<RoutingDecision>;
};
/** Opt-in verified-data lane; general conversation and sensitive decisions retain moderator policy. */
export class AgentTurnCoordinator {
  private readonly queue: ExecutionQueue;
  private readonly turnTimeoutMs: number;
  constructor(private readonly deps:CoordinatorDependencies, options: { turnTimeoutMs?: number; maxChats?: number } = {}){
    this.turnTimeoutMs = options.turnTimeoutMs ?? 45_000;
    this.queue = new ExecutionQueue({ timeoutMs: this.turnTimeoutMs, maxKeys: options.maxChats ?? 1000 });
  }
  async processInboundMessage(message:ChatMessage,delivery?:{historical?:boolean;replayed?:boolean;automationReplied?:boolean;automation?:AutomationTurnSignal;burstSize?:number}):Promise<DecisionResult>{
    if(delivery?.historical||delivery?.replayed)return {
      decision:{action:'ignore',intent:'replay',reasoning:'Historical or replayed inbound message',confidence:1,simulatedDelayMs:0},
      shouldSendImmediately:false
    };

    let release:()=>void;
    try {
      release = await this.queue.acquire(message.chatId);
    } catch (err) {
      if (err instanceof ConversationQueueError) {
        // A queued turn whose wait expired must never process next to the
        // still-active predecessor (WA-001/WA-002). Fail closed without any
        // side effect; durable recovery of dropped intake is WA-005's scope.
        // Admission rejections stay distinguishable from wait timeouts and
        // are logged server-side so operators see the pressure signal.
        logEvent('warn', 'turn_queue_rejected', { chat: hashChatId(message.chatId), reason: err.reason });
        return {
          decision:{action:'ignore',intent: err.reason === 'admission_full' ? 'admission_full' : 'turn_queue_expired',reasoning:`Turn not started: ${err.message}`,confidence:1,simulatedDelayMs:0},
          shouldSendImmediately:false
        };
      }
      throw err;
    }

    // Ownership is released only when the underlying turn actually settles.
    // A timed-out Promise is not a cancelled operation: an expired turn keeps
    // exclusive ownership of the chat so no successor can overlap its late
    // tool writes, and its eventual result is discarded rather than published.
    const processPromise = this.process(message, delivery?.automation ?? automationSignalFromLegacy(delivery?.automationReplied), delivery?.burstSize);
    void processPromise.then(() => release(), () => release());

    let turnTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        processPromise,
        new Promise<never>((_resolve, reject) => {
          turnTimer = setTimeout(() => reject(new Error(`Agent turn timed out after ${this.turnTimeoutMs}ms`)), this.turnTimeoutMs);
        })
      ]);
    }
    catch (err: unknown) {
      // Fail closed with an ignore decision: a timed-out turn must not publish,
      // send, or masquerade as a persisted draft.
      return {
        decision: {
          action: 'ignore',
          intent: 'processing_timeout',
          reasoning: `Turn processing error or timeout (${describeError(err)})`,
          confidence: 0,
          simulatedDelayMs: 0
        },
        shouldSendImmediately: false
      };
    }
    finally {
      if (turnTimer) clearTimeout(turnTimer);
    }
  }
  /**
   * #318: a sales reply the agent held is kept as a draft for the owner. If the draft cannot
   * be saved the turn ends with nothing sent; it never falls through to another reply path.
   */
  private salesOutcome(message:ChatMessage, decision:AgentDecision, shouldSendImmediately:boolean):DecisionResult{
    if (decision.action !== 'draft' || !this.deps.memory.saveDraft) return { decision, shouldSendImmediately };
    const draftCreated:AgentDraft = {
      id: `draft_sales_${crypto.randomUUID()}`,
      chatId: message.chatId,
      incomingMessageId: message.id,
      incomingText: message.text ?? '',
      proposedReply: decision.replyText ?? '',
      reasoning: decision.reasoning,
      confidence: decision.confidence,
      status: 'pending',
      createdAt: Date.now()
    };
    try {
      this.deps.memory.saveDraft(draftCreated);
    } catch (err: unknown) {
      logEvent('warn', 'sales_draft_save_failed', { error: describeError(err) });
      return { decision, shouldSendImmediately: false };
    }
    return { decision, draftCreated, shouldSendImmediately: false };
  }
  private async process(message:ChatMessage,automation:AutomationTurnSignal,burstSize?:number):Promise<DecisionResult>{
    if (this.deps.ceoCommand && !message.isFromMe) {
      try {
        const ceoDecision = await this.deps.ceoCommand.tryHandle(message);
        if (ceoDecision) return ceoDecision;
      } catch {
        // Non-executive or failed parse falls through to normal chat handling.
      }
    }
    const settled = this.standDownAfterAutomation(message, await this.processCustomerTurn(message, burstSize), automation);
    return this.capReply(message, settled);
  }
  /**
   * #415: deterministic automation output wins the turn. The moderator stands down only
   * when a reply dispatched or may have dispatched ('unknown' holds, never sends and
   * never drops); when every dispatch provably failed the moderator answers as usual.
   * A would-be autopilot reply becomes an expiring held draft; a reaction-only reply is
   * suppressed; an already-held copilot draft is annotated, not duplicated. If the draft
   * cannot be saved the reply is still held — it never falls through to an immediate send.
   */
  private standDownAfterAutomation(message:ChatMessage,result:DecisionResult,automation:AutomationTurnSignal):DecisionResult{
    const plan=planStandDown(message,result,automation,Date.now());
    if(plan.kind==='pass'){
      if(automation.disposition==='failed'&&result.shouldSendImmediately){
        logEvent('info','automation_dispatch_failed',{chat:hashChatId(message.chatId),failed:automation.failedCount,rules:automation.ruleIds.join(',')});
      }
      return result;
    }
    const audit={chat:hashChatId(message.chatId),disposition:automation.disposition,
      dispatched:automation.dispatchedCount,failed:automation.failedCount,unknown:automation.unknownCount,
      rules:automation.ruleIds.join(',')};
    if(plan.kind==='suppressed'){
      logEvent('info','automation_standdown',{...audit,outcome:'suppressed',reaction:plan.decision.automationStandDown?.suppressedReaction??false});
      return {decision:plan.decision,shouldSendImmediately:false};
    }
    if(plan.kind==='already_held'){
      let draftCreated=result.draftCreated;
      try{
        const updated=this.deps.memory.setDraftHold?.(plan.draftId,plan.hold,plan.expiresAt);
        if(updated)draftCreated=updated;
        else if(draftCreated)draftCreated={...draftCreated,hold:plan.hold,expiresAt:plan.expiresAt};
      }catch(err:unknown){
        logEvent('warn','automation_standdown_hold_failed',{error:describeError(err)});
      }
      logEvent('info','automation_standdown',{...audit,outcome:'draft',alreadyHeld:true,draft:plan.draftId});
      return {decision:plan.decision,draftCreated,shouldSendImmediately:false};
    }
    logEvent('info','automation_standdown',{...audit,outcome:'draft',draft:plan.draft.id,reaction:plan.decision.automationStandDown?.suppressedReaction??false});
    if(!this.deps.memory.saveDraft)return {decision:plan.decision,shouldSendImmediately:false};
    const existing=this.deps.memory.getDraft?.(plan.draft.id);
    if(existing){
      if(existing.status==='pending')return {decision:plan.decision,draftCreated:existing,shouldSendImmediately:false};
      // A duplicate delivery must never resurrect a draft the owner already decided on.
      logEvent('warn','automation_standdown_draft_not_resurrected',{draft:plan.draft.id,status:existing.status});
      return {decision:plan.decision,shouldSendImmediately:false};
    }
    try{
      const superseded=this.deps.memory.expireHeldDraftsForChat?.(message.chatId,plan.draft.id)??[];
      if(superseded.length>0)logEvent('info','held_drafts_superseded',{chat:hashChatId(message.chatId),count:superseded.length});
      this.deps.memory.saveDraft(plan.draft);
    }catch(err:unknown){
      logEvent('warn','automation_standdown_draft_save_failed',{error:describeError(err)});
      return {decision:plan.decision,shouldSendImmediately:false};
    }
    return {decision:plan.decision,draftCreated:plan.draft,shouldSendImmediately:false};
  }
  /**
   * #416: when the owner set a cap and this conversation has used it up, the reply becomes a held
   * draft with a deterministic handoff note instead of going out. The count comes from the send
   * ledger, so it reflects what actually left and survives a restart.
   */
  private capReply(message:ChatMessage,result:DecisionResult):DecisionResult{
    const cap=this.deps.autopilotReplyCap??0;
    if(!Number.isFinite(cap)||cap<=0||!result.shouldSendImmediately)return result;
    let facts:ReplyCapFacts={cap,used:0};
    try{
      const ledger=this.deps.memory.getSendLedger?.();
      if(ledger){
        const rows=ledger.recentNetworkStarts(message.chatId,Date.now()-REPLY_CAP_LEDGER_WINDOW_MS);
        facts={cap,used:countAutopilotSinceReset(rows.map((row)=>row.intent))};
      }
    }catch(err:unknown){
      // The cap fails closed only when it can prove the count; an unreadable ledger never blocks a reply.
      logEvent('warn','reply_cap_ledger_unavailable',{error:describeError(err)});
      return result;
    }
    const plan=planReplyCapHold(message,result,facts,Date.now());
    if(plan.kind==='pass')return result;
    logEvent('info','autopilot_reply_cap_held',{chat:hashChatId(message.chatId),used:facts.used,cap:facts.cap});
    if(!this.deps.memory.saveDraft)return {decision:plan.decision,shouldSendImmediately:false};
    const existing=this.deps.memory.getDraft?.(plan.draft.id);
    if(existing){
      if(existing.status==='pending')return {decision:plan.decision,draftCreated:existing,shouldSendImmediately:false};
      logEvent('warn','reply_cap_draft_not_resurrected',{draft:plan.draft.id,status:existing.status});
      return {decision:plan.decision,shouldSendImmediately:false};
    }
    try{
      this.deps.memory.expireHeldDraftsForChat?.(message.chatId,plan.draft.id);
      this.deps.memory.saveDraft(plan.draft);
    }catch(err:unknown){
      logEvent('warn','reply_cap_draft_save_failed',{error:describeError(err)});
      return {decision:plan.decision,shouldSendImmediately:false};
    }
    return {decision:plan.decision,draftCreated:plan.draft,shouldSendImmediately:false};
  }
  private async processCustomerTurn(message:ChatMessage,burstSize?:number):Promise<DecisionResult>{
    const activeMode=this.deps.memory.getChat(message.chatId)?.agentMode??'autopilot';
    if(this.deps.planner&&activeMode==='autopilot'&&!message.isFromMe&&message.type==='text'&&
       !message.chatId.endsWith('@g.us')){
      try{
        const planned=await this.deps.planner.process(message);
        if(planned)return planned;
      }catch{
        // A failed durable replay guard may conceal a completed provider write.
        return {decision:{action:'ignore',intent:'provider_unknown',reasoning:'Inbound planner failed closed',confidence:1,simulatedDelayMs:0},shouldSendImmediately:false};
      }
    }
    const validBrand=!!this.deps.brandId && /^[A-Za-z0-9_-]{1,64}$/.test(this.deps.brandId);
    if(this.deps.salesAgent && validBrand && this.deps.brandId && activeMode!=='human' &&
       !message.isFromMe && message.type==='text' && !message.chatId.endsWith('@g.us') &&
       this.deps.salesAgent.shouldHandleTurn(this.deps.brandId, message.chatId, message.text ?? '')) {
      let salesResult: Awaited<ReturnType<SalesAgent['handleTurn']>> | undefined;
      try {
        salesResult = await this.deps.salesAgent.handleTurn({
          brandId: this.deps.brandId,
          message,
          agentMode: activeMode
        });
      } catch {
        // Fall back to standard moderator policy if sales turn fails.
      }
      if (salesResult) return this.salesOutcome(message, salesResult.decision, salesResult.shouldSendImmediately);
    }
    const readOnlyStock=/\bSKU[-_][A-Za-z0-9_-]{1,80}\b/i.test(message.text??'');
    const permitted=this.deps.enabled && validBrand && activeMode==='autopilot' &&
      !message.isFromMe && message.type==='text' && !message.chatId.endsWith('@g.us') && readOnlyStock;
    if(!permitted || !this.deps.brandId)return this.deps.moderator.processInboundMessage(message, burstSize ? { burstSize } : undefined);
    try{
      const resolved=await this.deps.operator.resolve({
        brandId:this.deps.brandId,contactId:message.chatId,text:message.text,
        workflowId:message.chatId+':'+message.id
      });
      const confirmed=resolved.status==='answered' && resolved.evidence.some(e=>e.kind==='provider');
      if(confirmed && resolved.reply.trim()){
        return {
          decision:{
            action:'reply',intent:'general_faq',replyText:resolved.reply,
            reasoning:'Verified read-only inventory connector',confidence:1,
            simulatedDelayMs:0,sendAsVoiceNote:false
          },shouldSendImmediately:true
        };
      }
    }catch{ /* provider/model failures retain the existing moderation path */ }
    return this.deps.moderator.processInboundMessage(message);
  }
}
