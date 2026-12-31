import type {Hono, Context, Next} from 'hono';
import { isAppLocalOwner, isAppOpenLocal, isAppOwnerSession } from '../server/dashboard-auth';
import {createHash,timingSafeEqual} from 'node:crypto';
import {BrandKnowledgeStore} from './brand-knowledge';
import {ActionJournal,ToolRegistry} from './tools';
import {GoogleSheetsInventory} from './sheets-inventory';
import {ConnectorSettings} from './connector-settings';
import {AutonomousOperator} from './autonomous-operator';
import {BoundedPlanner} from './bounded-planner';
import {WebScout} from './web-scout';
import {createWebSearchProvider} from '../ai/providers/web-search';
import {createTranscriptionProvider, createTtsProviderFromEnv, type TtsProvider} from '../ai/providers/speech';
import {createHostDraftProvider} from '../ai/providers/vertex-draft-host';
import type { CustomerTurnHistory } from '../sales/customer-state';
import type {LlmProvider} from '../ai/providers/llm-provider';
import {CustomerContextStore} from './customer-context';
import {FollowUpContactIdError,FollowUpStore,isFollowUpStatus} from './follow-ups';
import { pageQuery } from '../server/page-query';
import {QualityLoop} from './quality-loop';
import {DocumentExtractionService} from './media-service';
import {clockTruth} from '../ai/temporal-guard';
import {CAPABILITY_CONTRACT_VERSION, describeCapabilities, negotiateCapabilityContract, resolveCapability} from './capability-contract';
import {
  SalesAgent,
  SalesCatalogStore,
  SalesOrdersStore,
  SalesPipelineStore,
  processPendingStoreEvents,
  createStoreOrderFetcher,
  resolveStoreCredentialKey,
  registerSalesRoutes,
  ProposalStore,
  registerSalesTools,
  runDueCatalogFeedSyncs
} from '../sales';
import { describeError, logEvent } from '../observability/safe-log';
import type { SalesFollowUpContactResolver } from '../sales/follow-up-routing';
import { registerOfferLabTools } from './harness-tools';
import { registerRufloHarnessTools } from './ruflo-harness-tools';
import { TaskSwitchEngine } from './task-switch-engine';
import { PromptVersionStore } from '../prompts/prompt-versions';
import type { AuditRecorder } from '../observability/settings-audit';
import { TeamConsensusEngine } from './team-coordinator/executive/team-consensus-engine';
import { dataFilePath, existingDataFilePath, type DataFileId } from '../persistence/sqlite/data-files';
import type { PollResults } from '../domain/poll-message';
import { actorToolAuthMode } from './turn-actor';
import { AuditChain } from '../security/audit-chain';
import { OrderCancellationStore } from '../sales/order-cancellation-store';
import { sweepUnnotifiedCancellations, type CancellationLaneDeps } from '../sales/order-cancellation';
import { registerSalesCancellationRoutes } from '../sales/sales-cancellation-routes';
import { ChatOrderCaptureStore } from '../sales/chat-order-capture-store';
import { TransferClaimStore, transferClaimsEnabled } from '../sales/transfer-claims';
import { chatOrderCaptureEnabled } from '../sales/chat-order-lane';
import { DeliveryZonesStore } from '../sales/delivery-zones-store';
import { SetupProgressStore } from '../domain/setup-progress-store';
import { registerDeliveryZonesRoutes } from '../sales/delivery-zones-routes';
import { registerChatOrderAddressRoute } from '../sales/chat-order-address-route';
import { registerTransferClaimRoutes } from '../sales/transfer-claim-routes';
import { TimeRulesStore } from '../crm/time-rules-store';
import { registerTimeRulesRoutes } from '../crm/time-rules-routes';
import { ApprovalRoundsStore } from '../domain/approval-rounds-store';
import { registerApprovalRoundsRoutes, type ApprovalDrafts } from '../crm/approval-rounds-routes';
import { deliveryQuotesEnabled, registerDeliveryQuoteTool } from '../sales/delivery-quote-tool';

const validBrand=(id:string)=>/^[A-Za-z0-9_-]{1,64}$/.test(id);
const digest=(s:string)=>createHash('sha256').update(s).digest();
function isValidBase64(str: string): boolean {
  if (!str || str.length % 4 !== 0 || str.length > 21 * 1024 * 1024) return false;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    if (
      !(ch >= 65 && ch <= 90) &&
      !(ch >= 97 && ch <= 122) &&
      !(ch >= 48 && ch <= 57) &&
      ch !== 43 && ch !== 47 && ch !== 61
    ) {
      return false;
    }
  }
  return true;
}
export function createCapabilities(dataDir:string,model?:LlmProvider,{resolveFollowUpContact,directoryContactId,customerTurns,customerStateFloor,pollResults,pollList,tts,notices}:{
 resolveFollowUpContact?:SalesFollowUpContactResolver;
 /** Maps a chat JID to the identity directory's contact, where the transport keeps a directory. */
 directoryContactId?:(brandId:string,jid:string)=>string|undefined;
 /** #294: the customer's own recent messages, oldest first, for the trajectory reading. */
 customerTurns?:CustomerTurnHistory;
 /** #294: off by default; on, a cooling trajectory can only make a turn more conservative. */
 customerStateFloor?:boolean;
 /** #497: live poll results for the polls.results read tool (chat-scoped). */
 pollResults?:(chatId:string,pollMessageId:string)=>PollResults|undefined;
 pollList?:(chatId:string,limit:number)=>PollResults[];
 /** #258 slice 3: the runtime's TTS slot; derived from the Google credential route when absent. */
 tts?:TtsProvider;
 /** #944: where a cancellation request raises its owner notice. */
 notices?:CancellationLaneDeps['notices'];
}={}) {
 const path=(id:DataFileId)=>dataFilePath(id,dataDir);
 // A store built on its own before #247 may hold this data under its older file name.
 const existing=(id:DataFileId)=>existingDataFilePath(id,dataDir);
 const knowledge=new BrandKnowledgeStore({dbPath:existing('knowledge')});
 const journal=new ActionJournal({dbPath:path('actions')});
 const connectors=new ConnectorSettings({dbPath:path('connectors')});
 const customers=new CustomerContextStore({dbPath:existing('customers')});
 const followups=new FollowUpStore({dbPath:path('followups')});
 const quality=new QualityLoop({dbPath:path('quality')});
 const salesCatalog=new SalesCatalogStore({dbPath:path('salesCatalog')});
 const salesPipeline=new SalesPipelineStore({dbPath:path('salesPipeline')});
 // #459: one prompt-version store shared by the moderator (tenant), sales (campaign) and operator routes.
 const promptVersions=new PromptVersionStore({dbPath:path('promptVersions')});
 salesPipeline.setPromptVersionStore(promptVersions);
 // #464: store orders share the pipeline database file under their own migration stream.
 const salesOrders=new SalesOrdersStore({dbPath:path('salesPipeline')});
 // #462: commercial proposals share the pipeline file under their own migration stream.
 const proposals=new ProposalStore({dbPath:path('salesPipeline')});
 const taskEngine=new TaskSwitchEngine({dbPath:path('taskClaims')});
 const documents=new DocumentExtractionService();
 // #960: report-only unless WA_ACTOR_BOUND_TOOL_AUTH says enforce or off.
 const registry=new ToolRegistry(journal,actorToolAuthMode(process.env));
 // #930: the hash-chained audit of sensitive reads and changes.
 const auditChain=new AuditChain({dbPath:path('auditChain')});
 const webScout=model ? new WebScout(createWebSearchProvider(model)) : undefined;
 // #258 slice 3: speech slots negotiate through the capability contract —
 // transcription from the model's audio capability, synthesis from the
 // Google credential route (or the runtime's shared slot when wired).
 const transcription=model ? createTranscriptionProvider(model) : undefined;
 // #258 slice 4: the draft slot negotiates through the contract too —
 // available only when the provider can honor pinned draft generation.
 const draft=createHostDraftProvider({provider:model});
 const ttsSlot=tts ?? createTtsProviderFromEnv(process.env);
 const operator=new AutonomousOperator({knowledge,journal,registry,webScout});
 const planner=model ? new BoundedPlanner({model,registry,journal}) : undefined;
 // #944: customer cancellation asks become owner-confirmed requests, only with WA_ORDER_CANCELLATION_REQUESTS=1.
 const cancellationRequests=new OrderCancellationStore({dbPath:path('salesPipeline')});
 // #969: the owner's delivery zones, beside the pipeline; quoting reads them by code.
 const deliveryZones=new DeliveryZonesStore({dbPath:path('salesPipeline')});
 // #927: which first-run setup steps the owner skipped, beside the main store.
 const setupProgress=new SetupProgressStore({dbPath:path('main')});
 // #926: owner time rules and their run ledger, beside the proactive store.
 const timeRules=new TimeRulesStore({dbPath:path('proactiveIntelligence')});
 // #931: a client's deliverables and approval rounds, beside the proactive store.
 const approvalRounds=new ApprovalRoundsStore({dbPath:path('proactiveIntelligence')});
 // The lane needs somewhere to tell the owner; without the notice store it stays off.
 const cancellationsWanted=process.env.WA_ORDER_CANCELLATION_REQUESTS==='1';
 if(cancellationsWanted && !notices)logEvent('warn','order_cancellation_lane_unavailable',{reason:'no_notice_store'});
 const cancellations=cancellationsWanted && notices ? {requests:cancellationRequests,notices} : undefined;
 // #998: a notice that failed on a customer's turn goes out on the next sweep, not on the customer's next ask.
 if(cancellations)sweepUnnotifiedCancellations(cancellations);
 const cancellationNoticeTimer=cancellations ? setInterval(()=>sweepUnnotifiedCancellations(cancellations),5*60_000) : undefined;
 cancellationNoticeTimer?.unref();
 // #945: orders taken in the chat, only with WA_CHAT_ORDER_CAPTURE=1; the owner hears of each through the notices.
 const chatOrderCaptures=new ChatOrderCaptureStore({dbPath:path('salesPipeline')});
 // #1131: prepaid transfer references for chat orders, only with WA_CHAT_ORDER_TRANSFER_CLAIMS=1 as well.
 const transferClaims=chatOrderCaptureEnabled() && transferClaimsEnabled() ? new TransferClaimStore({dbPath:path('salesPipeline')}) : undefined;
 const transfers=transferClaims ? {claims:transferClaims,orders:salesOrders,notices} : undefined;
 const chatOrders=chatOrderCaptureEnabled() ? {captures:chatOrderCaptures,orders:salesOrders,catalog:salesCatalog,notices,offerTransfer:Boolean(transfers)} : undefined;
 const salesAgent=model ? new SalesAgent({model,catalog:salesCatalog,pipeline:salesPipeline,orders:salesOrders,cancellations,chatOrders,transfers,knowledge,followups,resolveFollowUpContact,customerTurns,customerStateFloor}) : undefined;
 registerSalesTools({registry,brandId:'default',catalog:salesCatalog,pipeline:salesPipeline,orders:salesOrders,followups,resolveFollowUpContact,
  workflowContact:journal.workflowContact.bind(journal)});
 // #969: the agent quotes delivery fees from the owner's zones only with WA_DELIVERY_QUOTES=1.
 if(deliveryQuotesEnabled())registerDeliveryQuoteTool({registry,brandId:'default',zones:deliveryZones});
 // #464: scheduled feed re-sync + a safety drain for store events whose
 // intake-time processing was interrupted. Swings stay held for the owner.
 // #464: id-only store deliveries are fetched with the owner's sealed store API credentials.
 const storeOrderFetcher=createStoreOrderFetcher({orders:salesOrders,key:resolveStoreCredentialKey(process.env)});
 let catalogSyncRunning=false;
 const catalogSyncTimer=setInterval(()=>{
  if(catalogSyncRunning)return;
  catalogSyncRunning=true;
  void (async()=>{
   try{
    await runDueCatalogFeedSyncs(salesCatalog);
    await processPendingStoreEvents({orders:salesOrders,pipeline:salesPipeline,fetchOrder:storeOrderFetcher});
   }catch(error){
    logEvent('warn','catalog_sync_tick_failed',{error:describeError(error)});
   }finally{
    catalogSyncRunning=false;
   }
  })();
 },5*60_000);
 catalogSyncTimer.unref();
 // #497: poll results are the current conversation's own data — chat-scoped,
 // the chat id always comes from the turn binding, never from model input.
 if(pollResults&&pollList){
  registry.register('default',{name:'polls.results',kind:'read',customerLane:'chat_scoped',scope:'polls:read',
   scopeToChat:(input,chatId)=>({...(typeof input==='object'&&input!==null?input:{}),chatId}),
   description:'Read native poll results for this conversation: latest poll by default, or one poll by pollMessageId. Returns per-option tallies, total voters, and lifecycle state.',
   parameters:{type:'OBJECT',properties:{pollMessageId:{type:'STRING'}}},
   validate:(v):v is {chatId?:string;pollMessageId?:string}=>typeof v==='object'&&v!==null&&(!('pollMessageId' in v)||typeof (v as {pollMessageId?:unknown}).pollMessageId==='string'),
   execute:async(input,ctx)=>{
    const chatId=ctx.customerChatId;
    if(!chatId)return {found:false,reason:'unknown_contact'};
    const results=input.pollMessageId?pollResults(chatId,input.pollMessageId):pollList(chatId,1)[0];
    if(!results)return {found:false,reason:'no_polls'};
    return {found:true,poll:{
     pollMessageId:results.pollMessageId,question:results.question,state:results.state,
     selectableCount:results.selectableCount,totalVoters:results.totalVoters,
     options:results.options.map(option=>({index:option.index,name:option.name,votes:option.votes})),
     ...(results.expiresAt!==undefined?{expiresAt:results.expiresAt}:{}),
     ...(results.closedAt!==undefined?{closedAt:results.closedAt}:{})
    }};
   }
  });
 }
 registerOfferLabTools(registry,'default');
 // #296: the harness consensus tools share the autopilot's store; CEO notices recorded here
 // stay pending until the autopilot flush delivers them through the executive send path.
 const consensusEngine=new TeamConsensusEngine({dbPath:path('teamConsensus')});
 registerRufloHarnessTools(registry,'default',{taskEngine,consensusEngine});
 const registerSheet=(brandId:string,sheetId:string,gid?:string)=>{
  const provider=new GoogleSheetsInventory({sheetId,gid});
  registry.register(brandId,{name:'inventory.lookup',kind:'read',customerLane:'public_catalog',scope:'inventory:read',
   description:'Look up available inventory by exact product SKU',
   parameters:{type:'OBJECT',properties:{sku:{type:'STRING'}},required:['sku']},
   validate:(v):v is {sku:string}=>typeof v==='object' && v!==null && 'sku' in v && typeof v.sku==='string' && v.sku.length<129,
   execute:async({sku})=>provider.lookup(sku)
  });
 };
 for(const item of connectors.listSheets())registerSheet(item.brandId,item.sheetId,item.gid);
  return {knowledge,journal,connectors,customers,followups,directoryContactId,quality,salesCatalog,salesPipeline,salesOrders,cancellationRequests,deliveryZones,setupProgress,chatOrderCaptures,transferClaims,timeRules,approvalRounds,proposals,salesAgent,auditChain,documents,registry,operator,planner,webScout,transcription,draft,tts:ttsSlot,registerSheet,promptVersions,
   close:()=>{clearInterval(catalogSyncTimer);clearInterval(cancellationNoticeTimer);knowledge.close();journal.close();connectors.close();customers.close();followups.close();quality.close();salesCatalog.close();salesPipeline.close();salesOrders.close();cancellationRequests.close();deliveryZones.close();setupProgress.close();timeRules.close();approvalRounds.close();chatOrderCaptures.close();transferClaims?.close();proposals.close();auditChain.close();taskEngine.close();promptVersions.close();}
 };
}
export type CapabilityEngine=ReturnType<typeof createCapabilities>;

export function registerCapabilityRoutes(app:Hono, capabilities:CapabilityEngine, token:string, proposalBrand?: string, settingsAudit?: AuditRecorder, drafts?: ApprovalDrafts) {
 const auth=async(c:Context,next:Next)=>{
  if(isAppOwnerSession(app,c)||isAppLocalOwner(app)){await next();return undefined;}
  if(!token){
   if(isAppOpenLocal(app) && (c.req.method==='GET'||c.req.method==='HEAD'||c.req.method==='OPTIONS')){await next();return undefined;}
   return c.json({error:'Owner token is not configured'},503);
  }
  const provided=c.req.header('x-agent-owner-token')??'';
  if(!provided || !timingSafeEqual(digest(provided),digest(token)))return c.json({error:'Unauthorized'},401);
  await next();
  return undefined;
 };
 app.use('/api/brands/*',auth);
 app.use('/api/agent/*',auth);

 app.get('/api/agent/status',(c)=>c.json({available:true,configuredTools:capabilities.registry.list('default').length,clock:clockTruth(),contractVersion:CAPABILITY_CONTRACT_VERSION}));

 // #208: what this runtime can offer right now, and whether the caller speaks the same contract.
 // A missing dependency is reported per capability with 200, so a partial install never crashes a
 // caller; only a contract version this runtime does not serve is refused.
 app.get('/api/agent/capabilities',(c)=>{
  const negotiation=negotiateCapabilityContract(c.req.header('x-agent-contract-version'));
  if(!negotiation.ok)return c.json({error:negotiation.code,contractVersion:CAPABILITY_CONTRACT_VERSION},negotiation.code==='VERSION_MISMATCH'?409:400);
  const described=describeCapabilities((key)=>key==='webScout' ? capabilities.webScout?.available === true : key==='voiceTranscription' ? capabilities.transcription?.available === true : key==='voiceSynthesis' ? capabilities.tts.available : key==='draftGeneration' ? capabilities.draft.available : capabilities[key] !== undefined);
  // #204: `?capability=` accepts an id or an alias and answers the canonical entry.
  const requested=c.req.query('capability');
  if(requested!==undefined){
   const declaration=resolveCapability(requested);
   const entry=declaration?described.find((item)=>item.id===declaration.id):undefined;
   if(!entry)return c.json({error:'UNKNOWN_CAPABILITY',contractVersion:negotiation.version},404);
   return c.json({contractVersion:negotiation.version,capabilities:[entry],...(declaration&&declaration.id!==requested.trim().toLowerCase()?{resolvedFrom:requested.trim().toLowerCase()}:{})});
  }
  return c.json({contractVersion:negotiation.version,capabilities:described});
 });

 // Owner-authenticated planner runtime. Callers are trusted owners, never inbound WhatsApp contacts.
 app.post('/api/agent/plan',async(c)=>{
  const body=await c.req.json().catch(()=>null);
  if(!body||typeof body!=='object'||Array.isArray(body) ||
   typeof body.brandId!=='string'||!validBrand(body.brandId)||
   typeof body.contactId!=='string'||!body.contactId.trim()||body.contactId.length>128||[...body.contactId].some((ch:string)=>ch.charCodeAt(0)<32)||
   typeof body.goal!=='string'||!body.goal.trim()||body.goal.length>2000||
   !Array.isArray(body.allowedScopes)||body.allowedScopes.length>64||
   body.allowedScopes.some((s:unknown)=>typeof s!=='string'||!s.trim()||s.length>128)||
   (body.workflowId!==undefined&&(typeof body.workflowId!=='string'||! /^[A-Za-z0-9:_-]{1,128}$/.test(body.workflowId)))||
   (body.maxSteps!==undefined&&(!Number.isInteger(body.maxSteps)||body.maxSteps<1||body.maxSteps>8))||
   (body.allowWrites!==undefined&&typeof body.allowWrites!=='boolean'))
    return c.json({error:'Invalid planner request'},400);
  if(!capabilities.planner)return c.json({error:'Planner model is not configured'},503);
  try {
   return c.json(await capabilities.planner.run({brandId:body.brandId,contactId:body.contactId,goal:body.goal,
    workflowId:body.workflowId,allowedScopes:body.allowedScopes,allowWrites:body.allowWrites===true,maxSteps:body.maxSteps,
    // #439: owner-authenticated route; owner reads keep their granted scopes.
    lane:'owner'}));
  }catch(err){
   if(err instanceof Error&&/Workflow identity conflict|Invalid workflow identity/.test(err.message))
    return c.json({error:'Workflow identity conflict'},409);
   return c.json({error:'Planner unavailable'},503);
  }
 });

 app.get('/api/brands/:brandId/sources',(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  return c.json({sources:capabilities.knowledge.listSources(brandId)});
 });
 app.post('/api/brands/:brandId/documents/ingest',async(c)=>{
  const brandId=c.req.param('brandId');
  const body=await c.req.json().catch(()=>({}));
  const supported=['text/plain','text/markdown','text/csv','text/html','application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/vnd.openxmlformats-officedocument.presentationml.presentation'];
  if(!validBrand(brandId) || !supported.includes(body.mimeType) || typeof body.locator!=='string' || !body.locator.trim() || body.locator.length>256 || !['official','working','external'].includes(body.authority) || !isValidBase64(body.base64))return c.json({error:'Invalid document request'},400);
  try{
   const extracted=await capabilities.documents.extract({brandId,messageId:'owner:'+body.locator,mimeType:body.mimeType,data:Buffer.from(body.base64,'base64')});
   const normalized=capabilities.documents.toKnowledgeContent(extracted);
   const version=await capabilities.knowledge.ingest({brandId,type:normalized.type,locator:body.locator,content:normalized.content,authority:body.authority});
   return c.json({...version,preview:extracted.sections.slice(0,10),sectionCount:extracted.sections.length},201);
  }catch(err){return c.json({error:err instanceof Error?err.message:'Document extraction failed'},422);}
 });
 app.post('/api/brands/:brandId/sources',async(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  const body=await c.req.json().catch(()=>({}));
  if(!body || typeof body!=='object' || typeof body.locator!=='string' || typeof body.content!=='string' || !['text','faq','csv'].includes(body.type) || !['official','working','external'].includes(body.authority)) return c.json({error:'Invalid source'},400);
  try {
   const result=await capabilities.knowledge.ingest({brandId,type:body.type,locator:body.locator,content:body.content,authority:body.authority,locale:body.locale});
   return c.json(result,201);
  }catch(err){return c.json({error:err instanceof Error?err.message:'Invalid source'},400);}
 });
 app.delete('/api/brands/:brandId/sources/:sourceId',(c)=>{
  const {brandId,sourceId}=c.req.param();
  if(!validBrand(brandId)||! /^[a-f0-9]{64}$/.test(sourceId))return c.json({error:'Invalid source identity'},400);
  if(!capabilities.knowledge.retireSource(brandId,sourceId))return c.json({error:'Active source not found'},404);
  return c.json({retired:true,sourceId});
 });
 app.get('/api/brands/:brandId/conflicts',(c)=>{
  const brandId=c.req.param('brandId');
  if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  return c.json({conflicts:capabilities.knowledge.listConflicts(brandId)});
 });
 app.post('/api/brands/:brandId/retrieve',async(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  const body=await c.req.json().catch(()=>({}));
  if(typeof body.question!=='string' || body.question.length>2000)return c.json({error:'Invalid query'},400);
  return c.json(await capabilities.knowledge.retrieve({brandId,question:body.question,limit:body.limit}));
 });
 app.post('/api/brands/:brandId/web/search',async(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  if(!capabilities.webScout)return c.json({error:'Grounded search not configured'},503);
  if(!capabilities.webScout.available)return c.json({error:'Grounded search unavailable'},503);
  const body=await c.req.json().catch(()=>({}));
  if(typeof body.question!=='string' || !body.question.trim() || body.question.length>2000 || (body.freshnessNeed && !['current','recent','stable'].includes(body.freshnessNeed)))return c.json({error:'Invalid search request'},400);
  try{return c.json(await capabilities.webScout.search({question:body.question,geography:body.geography,freshnessNeed:body.freshnessNeed??'current',maxSources:body.maxSources}));}
  catch{return c.json({error:'Grounded search unavailable'},503);}
 });
 app.get('/api/brands/:brandId/tools',(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  return c.json({tools:capabilities.registry.list(brandId)});
 });
 app.post('/api/brands/:brandId/connectors/google-sheets',async(c)=>{
  const brandId=c.req.param('brandId');if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  const body=await c.req.json().catch(()=>({}));
  if(typeof body.sheetId!=='string' || (body.gid!==undefined && typeof body.gid!=='string'))return c.json({error:'Invalid sheet'},400);
  try{
   const sheet=new GoogleSheetsInventory({sheetId:body.sheetId,gid:body.gid});
   capabilities.connectors.setSheet(brandId,body.sheetId,body.gid);
   capabilities.registerSheet(brandId,body.sheetId,body.gid);
   return c.json({connected:Boolean(sheet),brandId,tool:'inventory.lookup'});
  }catch{return c.json({error:'Invalid sheet configuration'},400);}
 });

 // A07 customer context: lineage and brand/contact isolation.
 app.get('/api/brands/:brandId/customers/:contactId/context',(c)=>{
  const {brandId,contactId}=c.req.param();
  if(!validBrand(brandId)||!contactId||contactId.length>128)return c.json({error:'Invalid identity'},400);
  return c.json(capabilities.customers.getContext({brandId,contactId}));
 });
 app.post('/api/brands/:brandId/customers/:contactId/facts',async(c)=>{
  const {brandId,contactId}=c.req.param();
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(brandId)||!contactId||contactId.length>128||!body||['key','value','sourceMessageId'].some(f=>typeof body[f]!=='string'||!body[f].trim()||body[f].length>2000))return c.json({error:'Invalid fact'},400);
  try{capabilities.customers.recordFact({brandId,contactId,...body});return c.json({recorded:true},201);}
  catch{return c.json({error:'Invalid fact'},400);}
 });
 app.post('/api/brands/:brandId/customers/:contactId/cases',async(c)=>{
  const {brandId,contactId}=c.req.param();
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(brandId)||!contactId||contactId.length>128||typeof body.intent!=='string'||!body.intent.trim()||body.intent.length>200||typeof body.sourceMessageId!=='string'||!body.sourceMessageId.trim()||body.sourceMessageId.length>128)return c.json({error:'Invalid case'},400);
  return c.json({caseId:capabilities.customers.openCase({brandId,contactId,intent:body.intent,sourceMessageId:body.sourceMessageId})},201);
 });
 app.post('/api/brands/:brandId/customers/:contactId/cases/:caseId/close',async(c)=>{
  const {brandId,contactId,caseId}=c.req.param();
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(brandId)||!contactId||!caseId||typeof body.providerReceiptId!=='string'||!body.providerReceiptId.trim()||body.providerReceiptId.length>128)return c.json({error:'Verified provider receipt required'},400);
  try{capabilities.customers.closeCase({brandId,contactId,caseId,providerReceiptId:body.providerReceiptId});return c.json({closed:true});}
  catch{return c.json({error:'Case not found or unverified'},409);}
 });
 app.post('/api/brands/:brandId/customers/:contactId/optout',(c)=>{
  const {brandId,contactId}=c.req.param();
  if(!validBrand(brandId)||!contactId||contactId.length>128)return c.json({error:'Invalid identity'},400);
  // Follow-ups are keyed by directory contact, so an opt-out by chat JID must reach that contact too.
  const directoryId=contactId.includes('@')?capabilities.directoryContactId?.(brandId,contactId):undefined;
  capabilities.followups.optOut(brandId,contactId,...(directoryId?[directoryId]:[]));
  return c.json({optedOut:true});
 });
 app.get('/api/brands/:brandId/followups',(c)=>{
  const brandId=c.req.param('brandId');
  const page=pageQuery(c,true);
  const status=c.req.query('status');
  if(!validBrand(brandId)||!page||(status!==undefined&&!isFollowUpStatus(status)))return c.json({error:'Invalid follow-up query'},400);
  c.header('Cache-Control','no-store');
  return c.json(capabilities.followups.page(brandId,{...page,status}));
 });
 // A08: schedule is separate from sending; only official Cloud API eligibility can dispatch.
 app.post('/api/brands/:brandId/followups',async(c)=>{
  const brandId=c.req.param('brandId');
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(brandId)||typeof body.contactId!=='string'||!body.contactId.trim()||body.contactId.length>128||typeof body.reason!=='string'||body.reason.length>200||typeof body.sourceWorkflowId!=='string'||body.sourceWorkflowId.length>128||typeof body.dueAt!=='number'||!Number.isFinite(body.dueAt))return c.json({error:'Invalid followup'},400);
  try{
   const triggerId=capabilities.followups.schedule({brandId,contactId:body.contactId,reason:body.reason,dueAt:body.dueAt,sourceWorkflowId:body.sourceWorkflowId,consentRef:body.consentRef,templateRef:body.templateRef});
   return c.json({triggerId},201);
  }catch(error){return c.json({error:error instanceof FollowUpContactIdError?error.message:'Invalid followup'},400);}
 });
 app.get('/api/brands/:brandId/followups/:id',(c)=>{
  const brandId=c.req.param('brandId');
  if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  const trigger=capabilities.followups.get(c.req.param('id'));
  if(!trigger||trigger.brandId!==brandId)return c.json({error:'Not found'},404);
  return c.json(trigger);
 });
 // A10: aggregate offline evaluation, no auto-promotion of unreviewed brand policy changes.
 app.post('/api/brands/:brandId/evaluations',async(c)=>{
  const brandId=c.req.param('brandId');
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(brandId)||typeof body.scenarioId!=='string'||body.scenarioId.length>128||typeof body.intent!=='string'||!body.intent||body.intent.length>128||typeof body.question!=='string'||body.question.length>2000||typeof body.resolved!=='boolean'||typeof body.supported!=='boolean')return c.json({error:'Invalid evaluation'},400);
  try{capabilities.quality.record({brandId,scenarioId:body.scenarioId,intent:body.intent,question:body.question,resolved:body.resolved,supported:body.supported,missingSource:body.missingSource});return c.json({recorded:true},201);}
  catch{return c.json({error:'Invalid evaluation'},400);}
 });
 app.get('/api/brands/:brandId/quality',(c)=>{
  const brandId=c.req.param('brandId');
  if(!validBrand(brandId))return c.json({error:'Invalid brand'},400);
  return c.json({scorecard:capabilities.quality.scorecard(brandId),gaps:capabilities.quality.gaps(brandId)});
 });

 app.post('/api/agent/resolve',async(c)=>{
  const body=await c.req.json().catch(()=>({}));
  if(!validBrand(body.brandId??'') || typeof body.contactId!=='string' || body.contactId.length>128 || typeof body.text!=='string' || body.text.length>2000 || !body.text.trim())return c.json({error:'Invalid request'},400);
  try{
   return c.json(await capabilities.operator.resolve({brandId:body.brandId,contactId:body.contactId,text:body.text}));
  }catch{return c.json({error:'Agent resolution failed'},500);}
 });
 registerSalesRoutes(app,{
  catalog:capabilities.salesCatalog,
  pipeline:capabilities.salesPipeline,
  salesAgent:capabilities.salesAgent,
  orders:capabilities.salesOrders,
  cancellations:capabilities.cancellationRequests,
  settingsAudit,
  storeCredentialKey:resolveStoreCredentialKey(process.env),
  proposals: proposalBrand && validBrand(proposalBrand) ? {
   store: capabilities.proposals,
   brandId: proposalBrand,
   owner: (c: Context) => {
    if (isAppOwnerSession(app, c)) return true;
    const provided = c.req.header('x-agent-owner-token');
    return Boolean(token && provided && timingSafeEqual(digest(provided), digest(token)));
   }
  } : undefined
 });
 registerSalesCancellationRoutes(app,{requests:capabilities.cancellationRequests,orders:capabilities.salesOrders,drafts,
  dialect:(brand)=>capabilities.salesPipeline.getConfig(brand).dialect});
 registerDeliveryZonesRoutes(app,{zones:capabilities.deliveryZones});
 registerChatOrderAddressRoute(app,{orders:capabilities.salesOrders,captures:capabilities.chatOrderCaptures});
 if(capabilities.transferClaims)registerTransferClaimRoutes(app,{claims:capabilities.transferClaims,orders:capabilities.salesOrders,audit:capabilities.auditChain});
 registerTimeRulesRoutes(app,{store:capabilities.timeRules,brandId:'default',settingsAudit});
 registerApprovalRoundsRoutes(app,{rounds:capabilities.approvalRounds,drafts,brandId:proposalBrand ?? 'default',
  dialect:(brand)=>capabilities.salesPipeline.getConfig(brand).dialect});
}
