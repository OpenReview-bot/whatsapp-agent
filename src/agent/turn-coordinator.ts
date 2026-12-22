import { describeError } from '../observability/safe-log';
import { automationSignalFromLegacy, planStandDown } from './automation-standdown';
import { planReplyCapHold } from './reply-cap';
import { commercialClaimGate } from '../domain/commercial-claims';
import type {AgentDecision, AgentDraft, AutomationTurnSignal, ChatMessage, ClaimGateTrace} from '../domain/types';
import type {ModeratorAgent} from '../ai/moderator-agent';
import type {MemoryStore} from '../domain/memory-store';
import type {AutonomousOperator} from './autonomous-operator';
import type {InboundPlanner} from './inbound-planner';
import type {JevRouteRequest, RoutingDecision} from '../ai/model-router';
import type {SalesAgent} from '../sales/sales-agent';
import type {CeoCommandHandler} from './team-coordinator/executive/ceo-command-handler';
import {ConversationQueueError, ExecutionQueue} from './execution-queue';
import {hashChatId, logEvent} from '../observability/safe-log';
import {isBookingSelectionId} from '../domain/booking-lane';
import {buildTurnEnvelope, type TurnLane} from '../ai/decision-envelope';

export type DecisionResult=Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>;
type CoordinatorDependencies={
  moderator:Pick<ModeratorAgent,'processInboundMessage'>;
  /** saveDraft keeps a held reply for the owner; without it a held reply is only dropped. */
  memory:Pick<MemoryStore,'getChat'>&Partial<Pick<MemoryStore,'saveDraft'|'getDraft'|'setDraftHold'|'expireHeldDraftsForChat'|'getMessage'|'saveClaimGateTrace'|'getDecisionEnvelopeStore'>>
  /** #416: only the per-chat ledger read the cap needs, so a stub is enough in tests. */
  &Partial<{getSendLedger:()=>{countAutopilotReplyTurns:(chatId:string,messageId:string,cap:number)=>number}}>;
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
  /** #214 slice 3: which lane produced each result, read once when the turn's envelope is written. */
  private readonly lanes = new WeakMap<DecisionResult, TurnLane>();
  private tag(result: DecisionResult, lane: TurnLane): DecisionResult {
    this.lanes.set(result, lane);
    return result;
  }
  /** Insert-only turn envelope; a failed write never changes the turn. */
  private recordTurnEnvelope(message: ChatMessage, result: DecisionResult, lane: TurnLane): void {
    const store = this.deps.memory.getDecisionEnvelopeStore;
    if (typeof store !== 'function') return;
    try {
      store.call(this.deps.memory).append(buildTurnEnvelope(message, result.decision, lane, Date.now()));
    } catch (err: unknown) {
      logEvent('warn', 'turn_envelope_write_failed', { chat: hashChatId(message.chatId), error: describeError(err) });
    }
  }
  constructor(private readonly deps:CoordinatorDependencies, options: { turnTimeoutMs?: number; maxChats?: number } = {}){
    this.turnTimeoutMs = options.turnTimeoutMs ?? 45_000;
    this.queue = new ExecutionQueue({ timeoutMs: this.turnTimeoutMs, maxKeys: options.maxChats ?? 1000 });
  }
  /**
   * #332: `deliver` runs inside the same per-chat lock as the model turn, so the next turn cannot be
   * decided while this reply is still going out. The turn timeout still covers only the model part;
   * a delivery that hangs holds the lock until it settles rather than being cut short mid-bubble.
   */
  /**
   * #495: re-read the focal message(s) from the store so the turn reasons
   * over corrected text, never the snapshot the burst buffer captured.
   * Deleted members contribute nothing; a deleted focal message (or a
   * burst whose every member was deleted) ends the turn unanswered.
   */
  private refreshFocalMessage(message:ChatMessage,burstMessageIds?:readonly string[]):{message:ChatMessage;deleted:boolean;snapshot:Map<string,{text:string;editedAt?:number;deletedAt?:number}>}{
    const snapshot=new Map<string,{text:string;editedAt?:number;deletedAt?:number}>();
    if(!this.deps.memory.getMessage)return {message,deleted:false,snapshot};
    const ids=burstMessageIds&&burstMessageIds.length>0?burstMessageIds:[message.id];
    const stored=new Map<string,ChatMessage>();
    for(const id of ids){
      const row=this.deps.memory.getMessage(message.chatId,id);
      if(row){stored.set(id,row);snapshot.set(id,{text:row.text,editedAt:row.editedAt,deletedAt:row.deletedAt});}
    }
    if(stored.size===0)return {message,deleted:false,snapshot};
    const focal=stored.get(message.id);
    const survivors=ids.map((id)=>stored.get(id)).filter((row):row is ChatMessage=>row!==undefined&&row.deletedAt===undefined);
    if((focal&&focal.deletedAt!==undefined)||survivors.length===0)return {message,deleted:true,snapshot};
    const textLines=survivors.map((row)=>row.text?.trim()).filter((text)=>Boolean(text)&&text!=='[رسالة]');
    const text=textLines.join('\n')||focal?.text||message.text;
    let quotedMessage=message.quotedMessage;
    const replyToId=message.replyToId??message.quotedMessage?.id;
    if(replyToId){
      const quoted=this.deps.memory.getMessage(message.chatId,replyToId);
      if(quoted){
        quotedMessage={
          id:quoted.id,sender:quoted.sender,
          senderName:quoted.isFromMe?'أنت':(quoted.senderName??message.quotedMessage?.senderName),
          text:quoted.deletedAt!==undefined?'':quoted.text,
          type:quoted.type,
          ...(quoted.editedAt!==undefined?{edited:true}:{}),
          ...(quoted.deletedAt!==undefined?{deleted:true}:{}),
        };
      }
    }
    return {
      message:{...message,text,quotedMessage,editedAt:focal?.editedAt,editCount:focal?.editCount},
      deleted:false,snapshot,
    };
  }

  private focalChangedSince(message:ChatMessage,snapshot:Map<string,{text:string;editedAt?:number;deletedAt?:number}>):'deleted'|'edited'|undefined{
    if(!this.deps.memory.getMessage||snapshot.size===0)return undefined;
    let edited=false;
    for(const [id,before] of snapshot){
      const now=this.deps.memory.getMessage(message.chatId,id);
      if(!now)continue;
      if(id===message.id&&now.deletedAt!==undefined&&before.deletedAt===undefined)return 'deleted';
      if(now.text!==before.text||now.editedAt!==before.editedAt||now.deletedAt!==before.deletedAt)edited=true;
    }
    return edited?'edited':undefined;
  }

  async processInboundMessage(message:ChatMessage,delivery?:{historical?:boolean;replayed?:boolean;automationReplied?:boolean;automation?:AutomationTurnSignal;burstSize?:number;burstMessageIds?:readonly string[]},deliver?:(result:DecisionResult)=>Promise<void>):Promise<DecisionResult>{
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
    let pendingSettle: Promise<void> | undefined;
    const runTurn = async (turnMessage: ChatMessage): Promise<DecisionResult> => {
      const processPromise = this.process(turnMessage, delivery?.automation ?? automationSignalFromLegacy(delivery?.automationReplied), delivery?.burstSize);
      pendingSettle = processPromise.then(() => undefined, () => undefined);
      let turnTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          processPromise,
          new Promise<never>((_resolve, reject) => {
            turnTimer = setTimeout(() => reject(new Error(`Agent turn timed out after ${this.turnTimeoutMs}ms`)), this.turnTimeoutMs);
          })
        ]);
      } catch (err: unknown) {
        // Fail closed with an ignore decision: a timed-out turn must not publish,
        // send, or masquerade as a persisted draft. It also keeps the chat: a timed-out
        // Promise is not a cancelled operation, so the lock is released only when it settles.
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
      } finally {
        if (turnTimer) clearTimeout(turnTimer);
      }
    };
    const deletedResult: DecisionResult = {
      decision: {
        action: 'ignore', intent: 'answered_message_deleted',
        reasoning: 'The answered message was deleted by its sender; no reply is sent to retracted text',
        confidence: 1, simulatedDelayMs: 0
      },
      shouldSendImmediately: false
    };

    try {
      // #495: the turn reasons over the corrected focal text. A message
      // deleted before the turn starts is never answered; an edit that
      // lands mid-turn replans the turn once against the corrected text,
      // and a mid-turn delete drops the produced reply.
      const focal = this.refreshFocalMessage(message, delivery?.burstMessageIds);
      let result: DecisionResult;
      if (focal.deleted) {
        logEvent('info', 'turn_skipped_answered_deleted', { chat: hashChatId(message.chatId) });
        result = deletedResult;
      } else {
        result = await runTurn(focal.message);
        if (result.decision.intent !== 'processing_timeout') {
          const changed = this.focalChangedSince(focal.message, focal.snapshot);
          if (changed === 'deleted') {
            logEvent('info', 'turn_reply_dropped_answered_deleted', { chat: hashChatId(message.chatId) });
            result = deletedResult;
          } else if (changed === 'edited') {
            const refreshed = this.refreshFocalMessage(message, delivery?.burstMessageIds);
            logEvent('info', 'turn_replanned_answered_edited', { chat: hashChatId(message.chatId) });
            result = refreshed.deleted ? deletedResult : await runTurn(refreshed.message);
          }
        }
      }

      const lane = this.lanes.get(result) ?? (result === deletedResult ? 'answered_deleted'
        : result.decision.intent === 'processing_timeout' ? 'timeout' : 'unknown');
      this.recordTurnEnvelope(focal.deleted ? message : focal.message, result, lane);
      if (!deliver) return result;
      try {
        await deliver(result);
      } catch (err: unknown) {
        // A delivery failure must not become a stuck lock, and it must not be swallowed either: the
        // caller's failure path is what releases the inbound jobs for a retry, so returning normally
        // would mark the turn complete with nothing sent and the customer never answered.
        logEvent('warn', 'turn_delivery_failed', { chat: hashChatId(message.chatId), error: describeError(err) });
        throw err;
      }
      return result;
    } finally {
      void (pendingSettle ?? Promise.resolve()).then(() => release());
    }
  }
  /**
   * #318: a sales reply the agent held is kept as a draft for the owner. If the draft cannot
   * be saved the turn ends with nothing sent; it never falls through to another reply path.
   */
  private salesOutcome(message:ChatMessage, decision:AgentDecision, shouldSendImmediately:boolean):DecisionResult{
    this.persistClaimGate(message, decision.claimGate);
    if (decision.action !== 'draft' || !this.deps.memory.saveDraft) return { decision, shouldSendImmediately };
    const draftCreated:AgentDraft = {
      id: `draft_sales_${crypto.randomUUID()}`,
      chatId: message.chatId,
      incomingMessageId: message.id,
      incomingText: message.text ?? '',
      proposedReply: decision.replyText ?? '',
      ...(decision.poll ? { poll: decision.poll } : {}),
      reasoning: decision.reasoning,
      confidence: decision.confidence,
      status: 'pending',
      createdAt: Date.now(),
      claimGate: decision.claimGate,
      // #459: the sales draft carries the prompt versions that produced it.
      ...(decision.promptStamp ? { promptStamp: decision.promptStamp } : {}),
      intent: decision.intent,
      gate: { action: 'draft', reason: 'sales_held', features: { claimGateHeld: Boolean(decision.claimGate?.unverified.length) } }
    };
    try {
      this.deps.memory.saveDraft(draftCreated);
    } catch (err: unknown) {
      logEvent('warn', 'sales_draft_save_failed', { error: describeError(err) });
      return { decision, shouldSendImmediately: false };
    }
    return { decision, draftCreated, shouldSendImmediately: false };
  }
  /**
   * #320: an operator reply that states something its own sources do not back waits for the owner, and
   * is kept as a draft so he sees it; if the draft cannot be saved nothing is sent.
   */
  /** #320: a sales or operator verdict is stored beside its turn like the moderator's, so the
   * sent reply (or the held draft once approved) renders its gate evidence beside the message. */
  private persistClaimGate(message:ChatMessage, claimGate:ClaimGateTrace|undefined):void{
    if (!claimGate || claimGate.claims.length === 0 || !this.deps.memory.saveClaimGateTrace) return;
    try {
      this.deps.memory.saveClaimGateTrace({ chatId: message.chatId, inboundMessageId: message.id, trace: claimGate, createdAt: Date.now() });
    } catch (err: unknown) {
      logEvent('warn', 'claim_gate_trace_save_failed', { chatId: message.chatId, error: describeError(err) });
    }
  }
  private heldOperatorOutcome(message:ChatMessage,reply:string,claimGate:ClaimGateTrace):DecisionResult{
    this.persistClaimGate(message, claimGate);
    const decision:AgentDecision={
      action:'draft',intent:'general_faq',replyText:reply,
      reasoning:`Operator reply held: ${claimGate.unverified.join(', ')} not in the operator's own sources`,
      confidence:1,simulatedDelayMs:0,sendAsVoiceNote:false,claimGate
    };
    if(!this.deps.memory.saveDraft)return {decision,shouldSendImmediately:false};
    try{
      this.deps.memory.saveDraft({
        id:`draft_operator_${crypto.randomUUID()}`,chatId:message.chatId,incomingMessageId:message.id,
        incomingText:message.text??'',proposedReply:reply,reasoning:decision.reasoning,confidence:1,
        status:'pending',createdAt:Date.now(),claimGate,
        intent:decision.intent,gate:{action:'draft',reason:'operator_claim_gate',features:{deterministic:true,claimGateHeld:true}}
      });
    }catch(err:unknown){
      logEvent('warn','operator_draft_save_failed',{error:describeError(err)});
    }
    return {decision,shouldSendImmediately:false};
  }
  private async process(message:ChatMessage,automation:AutomationTurnSignal,burstSize?:number):Promise<DecisionResult>{
    // #418: a matched tap already carries its deterministic intent. Command
    // parsing, planning, sales and operator lanes must not reinterpret the
    // tapped title as free text; the moderator answers the selection itself.
    // #461: booking taps take the same direct route in every resolver state,
    // so a stale slot tap re-offers instead of falling into free-text lanes.
    if (!message.isFromMe && (message.interactiveSelection?.status === 'matched' ||
        (message.interactiveSelection && isBookingSelectionId(message.interactiveSelection.selectedId)))) {
      return this.tag(await this.deps.moderator.processInboundMessage(message, burstSize ? { burstSize } : undefined), 'moderator_selection');
    }
    if (this.deps.ceoCommand && !message.isFromMe) {
      try {
        const ceoDecision = await this.deps.ceoCommand.tryHandle(message);
        if (ceoDecision) return this.tag(ceoDecision, 'ceo_command');
      } catch {
        // Non-executive or failed parse falls through to normal chat handling.
      }
    }
    const capHold = this.checkAutopilotReplyCap(message);
    if (capHold) return this.tag(capHold, 'reply_cap');
    const customer = await this.processCustomerTurn(message, burstSize);
    const final = this.standDownAfterAutomation(message, customer, automation);
    return final === customer ? final : this.tag(final, 'automation_standdown');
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
  /** Also called inside the serialized send queue, since several drafts can be computed before dispatch. */
  checkAutopilotReplyCap(message: ChatMessage): DecisionResult | undefined {
    const cap = this.deps.autopilotReplyCap ?? 0;
    if (!Number.isFinite(cap) || cap <= 0 || message.isFromMe ||
        (this.deps.memory.getChat(message.chatId)?.agentMode ?? 'autopilot') !== 'autopilot') return undefined;
    let used: number | null = null;
    try {
      used = this.deps.memory.getSendLedger?.().countAutopilotReplyTurns(message.chatId, message.id, cap) ?? null;
    } catch (err) {
      logEvent('warn', 'reply_cap_ledger_unavailable', { error: describeError(err) });
    }
    const plan = planReplyCapHold(message, { cap, used }, Date.now());
    if (!plan) return undefined;
    try {
      const existing = this.deps.memory.getDraft?.(plan.draft.id);
      if (existing?.status === 'pending') return { decision: plan.decision, shouldSendImmediately: false, draftCreated: existing };
      if (!existing && this.deps.memory.saveDraft) {
        this.deps.memory.expireHeldDraftsForChat?.(message.chatId, plan.draft.id);
        this.deps.memory.saveDraft(plan.draft);
        return { decision: plan.decision, shouldSendImmediately: false, draftCreated: plan.draft };
      }
    } catch (err) {
      logEvent('warn', 'reply_cap_draft_save_failed', { error: describeError(err) });
    }
    return { decision: plan.decision, shouldSendImmediately: false };
  }
  private async processCustomerTurn(message:ChatMessage,burstSize?:number):Promise<DecisionResult>{
    const activeMode=this.deps.memory.getChat(message.chatId)?.agentMode??'autopilot';
    if(this.deps.planner&&activeMode==='autopilot'&&!message.isFromMe&&message.type==='text'&&
       !message.chatId.endsWith('@g.us')){
      try{
        const planned=await this.deps.planner.process(message);
        if(planned)return this.tag(planned,'planner');
      }catch{
        // A failed durable replay guard may conceal a completed provider write.
        return this.tag({decision:{action:'ignore',intent:'provider_unknown',reasoning:'Inbound planner failed closed',confidence:1,simulatedDelayMs:0},shouldSendImmediately:false},'planner_failed');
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
      if (salesResult) return this.tag(this.salesOutcome(message, salesResult.decision, salesResult.shouldSendImmediately), 'sales');
    }
    const readOnlyStock=/\bSKU[-_][A-Za-z0-9_-]{1,80}\b/i.test(message.text??'');
    const permitted=this.deps.enabled && validBrand && activeMode==='autopilot' &&
      !message.isFromMe && message.type==='text' && !message.chatId.endsWith('@g.us') && readOnlyStock;
    if(!permitted || !this.deps.brandId)return this.tag(await this.deps.moderator.processInboundMessage(message, burstSize ? { burstSize } : undefined),'moderator');
    try{
      const resolved=await this.deps.operator.resolve({
        brandId:this.deps.brandId,contactId:message.chatId,text:message.text,
        workflowId:message.chatId+':'+message.id
      });
      const confirmed=resolved.status==='answered' && resolved.evidence.some(e=>e.kind==='provider');
      if(confirmed && resolved.reply.trim()){
        // #320: an operator reply is checked against the values the operator itself used, so a price
        // it read from the provider sends and one it did not read waits for the owner.
        const claimGate=resolved.claims?commercialClaimGate(resolved.reply,resolved.claims):undefined;
        if(claimGate && claimGate.unverified.length>0)return this.tag(this.heldOperatorOutcome(message,resolved.reply,claimGate),'operator_held');
        this.persistClaimGate(message, claimGate);
        return this.tag({
          decision:{
            action:'reply',intent:'general_faq',replyText:resolved.reply,
            reasoning:'Verified read-only inventory connector',confidence:1,
            simulatedDelayMs:0,sendAsVoiceNote:false,
            ...(claimGate&&claimGate.claims.length>0?{claimGate}:{})
          },shouldSendImmediately:true
        },'operator');
      }
    }catch{ /* provider/model failures retain the existing moderation path */ }
    return this.tag(await this.deps.moderator.processInboundMessage(message),'moderator');
  }
}
