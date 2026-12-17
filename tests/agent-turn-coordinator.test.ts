import {describe,expect,it} from 'bun:test';
import {AgentTurnCoordinator} from '../src/agent/turn-coordinator';
import type {AutonomousOperator} from '../src/agent/autonomous-operator';
import type {ModeratorAgent} from '../src/ai/moderator-agent';
import type {MemoryStore} from '../src/domain/memory-store';
import type {AgentDraft,ChatMessage} from '../src/domain/types';

const msg:ChatMessage={id:'inbound1',chatId:'201010000000@s.whatsapp.net',sender:'contact',text:'كم مخزون SKU-42?',type:'text',timestamp:1,isFromMe:false};
const agentReply:Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>={decision:{action:'reply',intent:'general_faq',replyText:'legacy',confidence:1,reasoning:'base',simulatedDelayMs:0},shouldSendImmediately:true};
const makeFixtures=(mode:'autopilot'|'copilot'|'human'='autopilot')=>{
 const calls:string[]=[];
 const drafts:AgentDraft[]=[];
 const moderator:Pick<ModeratorAgent,'processInboundMessage'>={processInboundMessage:async()=>{calls.push('moderator');return agentReply;}};
 const memory:Pick<MemoryStore,'getChat'|'saveDraft'|'getDraft'>={getChat:(chatId)=>({id:chatId,name:'Test',lastMessage:'',lastTimestamp:1,unreadCount:0,isGroup:chatId.endsWith('@g.us'),agentMode:mode}),saveDraft:(draft)=>{drafts.push(draft);},getDraft:(id)=>drafts.find((d)=>d.id===id)};
 const operator:Pick<AutonomousOperator,'resolve'>={resolve:async(input)=>{calls.push('operator:'+input.brandId);return {status:'answered',reply:'SKU-42 7 قطع',workflowId:'flow',evidence:[{kind:'provider',source:'inventory.lookup'}]};}};
 return {calls,drafts,moderator,memory,operator};
};
describe('Live WhatsApp turn coordination',()=>{
 it('uses verified provider result for explicitly enabled brand on Autopilot only',async()=>{
   const f=makeFixtures();
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
   const result=await handler.processInboundMessage(msg);
   expect(result.shouldSendImmediately).toBe(true);
   expect(result.decision.replyText).toBe('SKU-42 7 قطع');
   expect(f.calls).toEqual(['operator:shop_1']);
 });
 it('holds an operator reply that states a price its own sources do not back (#320)',async()=>{
   const f=makeFixtures();
   f.operator.resolve=async()=>{f.calls.push('operator');return {status:'answered',reply:'SKU-42 متوفر بـ 3000 جنيه',workflowId:'flow',evidence:[{kind:'provider',source:'inventory.lookup'}],claims:{amounts:[{value:4200,currency:'EGP'}],percents:[],commitments:[]}};};
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
   const result=await handler.processInboundMessage(msg);
   expect(result.decision.action).toBe('draft');
   expect(result.shouldSendImmediately).toBe(false);
   expect(result.decision.claimGate?.unverified.join(' ')).toContain('3000');
   expect(f.calls).toEqual(['operator']);
 });
 it('sends an operator reply that states the provider value it used (#320)',async()=>{
   const f=makeFixtures();
   f.operator.resolve=async()=>{f.calls.push('operator');return {status:'answered',reply:'SKU-42 متوفر بـ 4200 جنيه',workflowId:'flow',evidence:[{kind:'provider',source:'inventory.lookup'}],claims:{amounts:[{value:4200,currency:'EGP'}],percents:[],commitments:[]}};};
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
   const result=await handler.processInboundMessage(msg);
   expect(result.decision.action).toBe('reply');
   expect(result.shouldSendImmediately).toBe(true);
   expect(result.decision.claimGate?.unverified).toEqual([]);
 });
 it('always delegates to existing permission and mode policies when disabled or human',async()=>{
   for (const mode of ['human','copilot'] as const){
     const f=makeFixtures(mode);
     const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
     expect((await handler.processInboundMessage(msg)).decision.replyText).toBe('legacy');
     expect(f.calls).toEqual(['moderator']);
   }
   const f=makeFixtures();
   const h=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:false});
   await h.processInboundMessage(msg);
   expect(f.calls).toEqual(['moderator']);
 });
 it('does not turn missing, uncertain or group evidence into autonomous send',async()=>{
   const f=makeFixtures();
   f.operator.resolve=async()=>{f.calls.push('operator');return {status:'waiting_provider',reply:'لا أعلم',workflowId:'flow',evidence:[]};};
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
   expect((await handler.processInboundMessage(msg)).decision.replyText).toBe('legacy');
   expect(f.calls).toEqual(['operator','moderator']);
   f.calls.length=0;
   await handler.processInboundMessage({...msg,chatId:'a@g.us'});
   expect(f.calls).toEqual(['moderator']);
 });
 // #415: a deterministic automation reply wins the turn; the moderator must not double-text.
 it('stands the moderator down to a draft when an automation already replied',async()=>{
   const f=makeFixtures();
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:false});
   const result=await handler.processInboundMessage(msg,{automationReplied:true});
   expect(result.shouldSendImmediately).toBe(false);
   expect(result.decision.action).toBe('draft');
   expect(result.decision.automationStandDown?.reason).toBe('automation_already_replied');
   expect(result.decision.automationStandDown?.outcome).toBe('draft');
   expect(result.decision.automationStandDown?.heldDraftId).toBe(result.draftCreated?.id ?? '');
   expect(result.decision.simulatedDelayMs).toBe(0);
   expect(result.draftCreated?.proposedReply).toBe('legacy');
   expect(f.drafts).toHaveLength(1);
   expect(f.drafts[0]?.incomingMessageId).toBe(msg.id);
 });
 it('stands down the verified operator reply too',async()=>{
   const f=makeFixtures();
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:true});
   const result=await handler.processInboundMessage(msg,{automationReplied:true});
   expect(result.shouldSendImmediately).toBe(false);
   expect(result.draftCreated?.proposedReply).toBe('SKU-42 7 قطع');
   expect(f.drafts).toHaveLength(1);
 });
 it('leaves autopilot unchanged when no automation replied',async()=>{
   const f=makeFixtures();
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:false});
   const result=await handler.processInboundMessage(msg,{automationReplied:false});
   expect(result.shouldSendImmediately).toBe(true);
   expect(result.decision.action).toBe('reply');
   expect(result.decision.automationStandDown).toBeUndefined();
   expect(result.draftCreated).toBeUndefined();
   expect(f.drafts).toHaveLength(0);
 });
 it('suppresses a reaction-only reply without creating an empty draft',async()=>{
   const f=makeFixtures();
   f.moderator.processInboundMessage=async()=>({decision:{action:'reply',intent:'acknowledgement',suggestedReaction:'👍',confidence:1,reasoning:'closing',simulatedDelayMs:0},shouldSendImmediately:true});
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:false});
   const result=await handler.processInboundMessage(msg,{automationReplied:true});
   expect(result.shouldSendImmediately).toBe(false);
   expect(result.decision.action).toBe('ignore');
   expect(result.decision.suggestedReaction).toBeUndefined();
   expect(result.decision.automationStandDown?.reason).toBe('automation_already_replied');
   expect(result.decision.automationStandDown?.outcome).toBe('suppressed');
   expect(result.decision.automationStandDown?.suppressedReaction).toBe(true);
   expect(result.draftCreated).toBeUndefined();
   expect(f.drafts).toHaveLength(0);
 });
 it('does not double-draft a result already held for review',async()=>{
   const f=makeFixtures();
   const held:Awaited<ReturnType<ModeratorAgent['processInboundMessage']>>={decision:{action:'draft',intent:'general_faq',replyText:'held',confidence:0.5,reasoning:'copilot',simulatedDelayMs:0},draftCreated:{id:'draft_existing',chatId:msg.chatId,incomingMessageId:msg.id,incomingText:msg.text??'',proposedReply:'held',reasoning:'copilot',confidence:0.5,status:'pending',createdAt:1},shouldSendImmediately:false};
   f.moderator.processInboundMessage=async()=>held;
   const handler=new AgentTurnCoordinator({moderator:f.moderator,memory:f.memory,operator:f.operator,brandId:'shop_1',enabled:false});
   const result=await handler.processInboundMessage(msg,{automationReplied:true});
   expect(result.shouldSendImmediately).toBe(false);
   expect(result.draftCreated?.id).toBe('draft_existing');
   expect(result.decision.automationStandDown?.alreadyHeld).toBe(true);
   expect(result.decision.automationStandDown?.heldDraftId).toBe('draft_existing');
   expect(f.drafts).toHaveLength(0);
 });
});
