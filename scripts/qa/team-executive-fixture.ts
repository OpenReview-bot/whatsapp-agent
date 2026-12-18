// Isolated browser QA only: no real account, model or messaging transport.
import { serveStatic } from 'hono/bun';
import type { Database } from 'bun:sqlite';
import { TeamApprovalStore } from '../../src/agent/team-coordinator/approval-store';
import { TeamPolicyStore } from '../../src/agent/team-coordinator/policy-store';
import type {TeamPolicyRuntime} from '../../src/agent/team-coordinator/policy';
import type {TeamTextInput} from '../../src/agent/team-coordinator/delivery';
import {ContactIdentityDirectory} from '../../src/identity/contact-directory';
import {TeamDraftWorkflow} from '../../src/agent/team-coordinator/draft-workflow';
import {ObjectiveDraftPlanner} from '../../src/agent/team-coordinator/planner';
import {ExecutiveMemoryRepository} from '../../src/agent/team-coordinator/learning/repository';
import {PlaybookRepository} from '../../src/agent/team-coordinator/playbooks/repository';
import {ExecutiveRoomBindingStore} from '../../src/agent/team-coordinator/executive/room-binding';
import { TeamCoordinatorRepository } from '../../src/agent/team-coordinator/repository';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { openDatabase } from '../../src/persistence/sqlite/datastore';
import { GeminiProvider } from '../../src/ai/providers/gemini-provider';
const memoryStore = new MemoryStore({dataDir:':memory:'});
const ceoSettings = new CeoExecutiveSettingsStore(':memory:');
ceoSettings.updateSettings({ceoPhone:'+12025550100'});
ceoSettings.upsertRosterMember({name:'QA Original member',role:'Design',phone:'+12025550101'});
const chatId='12025550101@s.whatsapp.net';
ceoSettings.upsertFollowUpThread({chatId,employeeName:'QA Original member',taskSummary:'QA deliverable',ceoChatId:'12025550100@s.whatsapp.net'});
ceoSettings.createConflict({id:'qa-conflict',threadChatId:chatId,summary:'QA conflicting deadlines',status:'open',options:[{key:'A',label:'Wait'},{key:'B',label:'Escalate'}]});
if(process.argv.includes('--many')){
  for(let i=0;i<23;i++){
    const id='qa-page-'+i;
    ceoSettings.upsertFollowUpThread({chatId:id,employeeName:'QA page '+i,taskSummary:'QA pagination',ceoChatId:'qa-owner'},1000+i);
    ceoSettings.createConflict({id:'qa-page-conflict-'+i,threadChatId:id,summary:'QA pagination conflict',status:'open',options:[{key:'A',label:'Wait'}]},1000+i);
  }
}
const projectMode=process.argv.includes('--project');
const db=openDatabase(':memory:');
db.exec('PRAGMA foreign_keys = ON');
const owner={workspaceId:crypto.randomUUID(),actorId:crypto.randomUUID()};
const scope={workspaceId:owner.workspaceId,projectId:crypto.randomUUID(),objectiveId:crypto.randomUUID()};
const repo=new TeamCoordinatorRepository(db);
const memberId=crypto.randomUUID(),grantId=crypto.randomUUID(),consentSource=crypto.randomUUID();
const authority={workspaceId:owner.workspaceId,ownerId:owner.actorId,coordinatorId:crypto.randomUUID(),brandId:'synthetic-browser-qa',transportAccountId:crypto.randomUUID()};
const directory=new ContactIdentityDirectory({dbPath:':memory:',verifyEvidence:()=>true});
const jid='12025550101@s.whatsapp.net';
const now=Date.now();
const inputs=new Map<string,TeamTextInput>();
const ownerPrincipal={...owner,role:'owner' as const};
const coordinator={workspaceId:owner.workspaceId,actorId:authority.coordinatorId,role:'coordinator' as const};
const canRead=(candidate:{workspaceId:string;actorId:string;projectId:string},connection:Database)=>connection===db&&connection.inTransaction&&candidate.actorId===owner.actorId&&candidate.workspaceId===owner.workspaceId&&candidate.projectId===scope.projectId;
const runtime:TeamPolicyRuntime={now,policyRevision:2,projectMode:'copilot',chatMode:'autopilot',usedActions:0,paused:false,risk:'standard',
delivery:{transport:'meta-cloud',transportAccountId:authority.transportAccountId,releaseApproved:true,recipientOptIn:true,humanEscalation:true,initiating:false,lastInboundAt:now-100,approvedTemplate:false}};
const planner=new ObjectiveDraftPlanner({modelId:'synthetic-browser',model:{generateOnce:async()=>({actualModelId:'synthetic-browser',text:JSON.stringify({objective:'QA draft review',tasks:[{key:'review',title:'Review QA deliverable',assigneeId:null,criteria:['Verify fixture'],deadline:'none'}],dependencies:[],questions:[]})})}});
const workflow=new TeamDraftWorkflow(db,owner,planner,(candidate,_facts,connection)=>canRead(candidate,connection));

if(projectMode){
  repo.createProject(scope.workspaceId,scope.projectId);
  repo.createObjective(scope);
  const policy=new TeamPolicyStore(db,authority,directory);
  directory.observeAlias({brandId:authority.brandId,jid});
  directory.observeAlias({brandId:authority.brandId,jid:'90123@lid'});
  directory.verifyAliasRelationship({brandId:authority.brandId,primaryJid:jid,relatedJid:'90123@lid',source:'owner_verified',evidenceRef:consentSource});
  policy.recordEnrollment(ownerPrincipal,{...scope,memberId,jid,intent:'grant',consentSource,expectedRevision:0},now);
  policy.issueGrant(ownerPrincipal,{...scope,grantId,expectedRevision:0,memberIds:[memberId],actions:['ask'],purpose:'synthetic-review',mode:'copilot',maxActions:3,startsAt:now,endsAt:now+600_000,policyRevision:2,approvedInstructionIds:[]});
  const approvals=new TeamApprovalStore(db,authority,directory);

  for(let index=0;index<21;index++){
    const taskId=crypto.randomUUID(), criterionId=crypto.randomUUID();
    repo.commitTask({kind:'create',task:{...scope,id:taskId,assigneeId:memberId,title:'Synthetic task '+index,dueAt:null,zone:'UTC',state:'proposed',health:'unknown',revision:0,criteriaIds:[criterionId]},criteria:[{...scope,id:criterionId,taskId,verification:'reviewer_evidence',reviewerId:owner.actorId}],mutationId:crypto.randomUUID(),actorId:owner.actorId,occurredAt:now,outboxId:crypto.randomUUID()});
    if(index<2){
      repo.commitTask({...scope,kind:'transition',taskId,command:{kind:'assign',expectedRevision:0},mutationId:crypto.randomUUID(),actorId:owner.actorId,occurredAt:now,outboxId:crypto.randomUUID()});
      const input:TeamTextInput={sourceKind:'team',sourceId:crypto.randomUUID(),sourceRevision:1,policyRevision:2,actionKind:'text',chatId:jid,text:'QA approval '+index,expiresAt:now+300_000,recipientBinding:directory.bindRecipient({brandId:authority.brandId,jid}),team:{...scope,taskId,taskRevision:1,memberId,enrollmentRevision:1,consentGeneration:1,grantId,grantRevision:1,approvalId:crypto.randomUUID(),approvalRevision:1,transportAccountId:authority.transportAccountId,action:'ask'}};
      approvals.propose(coordinator,input,{purpose:'synthetic-review'},runtime);inputs.set(input.team.approvalId,input);
    }
  }
  new ExecutiveMemoryRepository(db).createMemory({...scope,kind:'owner_rule',normalizedKey:'qa-rule',content:'QA memory rule',authorPrincipalId:owner.actorId,sourceEventIds:['qa']});
  new PlaybookRepository(db).publishRevision({...scope,ownerPrincipalId:owner.actorId,slug:'qa-playbook',steps:[{role:'owner',action:'review'}],requiredCapabilities:[],sourceEpisodeId:'qa'});
  new ExecutiveRoomBindingStore(db).bindRoom({workspaceId:owner.workspaceId,roomId:'120363000000001@g.us',ownerPrincipalId:owner.actorId,ownerCanonicalJid:'12025550100@s.whatsapp.net',assistantCanonicalJid:jid,assistantAccountId:authority.transportAccountId,ownerProofVerified:true,memberJids:['12025550100@s.whatsapp.net',jid]});
}
const app=createApiServer({memoryStore,moderatorAgent:new ModeratorAgent(new GeminiProvider(new GeminiClient({apiKey:'fixture-no-model-call'})),memoryStore),sse:new SSEBroadcaster(),ceoSettings,funnelDisabled:true,dashboardToken:projectMode?'local-team-qa-only':'',
  ...(projectMode?{teamCoordinatorContext:true,teamCoordinatorProjects:{candidateProjectIds:[scope.projectId]},teamCoordinatorMetadata:true,teamCoordinatorRoster:true,
    teamCoordinatorDigest:{database:db,dashboardOwner:owner,canReadProject:canRead},
    teamCoordinatorApprovalPreview:true,teamCoordinatorApproval:{authority,directory,now:()=>now,canDecideProject:canRead,resolveApproval:(candidate,connection)=>{const input=inputs.get(candidate.approvalId);return input&&canRead(candidate,connection)?{input,runtime}:undefined}},
    teamCoordinatorEnrollment:{canManageProject:canRead},teamCoordinatorLibraries:{canManageProject:canRead,readRoomMembers:async()=>['12025550100@s.whatsapp.net',jid]},
    teamCoordinatorDraft:{workflow,resolveCurrentProject:candidate=>candidate.actorId===owner.actorId&&candidate.workspaceId===owner.workspaceId&&candidate.projectId===scope.projectId?{principal:{role:'owner',id:owner.actorId,workspaceId:owner.workspaceId},project:{id:scope.projectId,workspaceId:scope.workspaceId,zone:'UTC'},allowedPeople:[]}:undefined}
  }:{})});
app.get('/__team_qa_fixture',c=>c.json({fixture:'team-executive-qa',projectMode}));
app.get('/__team_qa_receipts',c=>c.json({approvals:projectMode?db.query('SELECT resolution FROM tc_approvals ORDER BY approval_id').all():[],outbox:projectMode?db.query('SELECT COUNT(*) AS n FROM tc_outbox').get():null}));
app.all('/api/*',c=>c.json({error:'Fixture route unavailable'},404));
app.use('/*',serveStatic({root:'./ui/dist'}));
app.get('*',serveStatic({path:'./ui/dist/index.html'}));
const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch:app.fetch});
console.log('FIXTURE_PORT='+server.port);
