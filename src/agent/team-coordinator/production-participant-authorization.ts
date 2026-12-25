import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import {ContactIdentityDirectory,type IdentityEvidenceClaim} from '../../identity/contact-directory';
import {sqliteTransaction} from '../../domain/sqlite-values';
import type {TeamProviderMessage} from '../../transport/whatsapp-socket';
import {ContactOnboardingService,type ConsentEvidence} from './executive/enrollment';
import {TeamPolicyStore,type GrantCommand,type Grant} from './policy-store';
import type {ProductionTeamCoordinatorHost} from './production-host';
import type {TaskScope} from './contracts';
import { runMigrations } from '../../persistence/sqlite/migrations';
import { scrubCredentials } from '../../domain/credential-scrubber';
import type {
  AssigneeVerdict, ConsentAuditEntry, ConsentCheckContext, ConsentState,
  ConsentedRosterEntry, ConsentedRosterScope, ConsentedRosterSource,
} from './consented-roster';

type Account={account_id:string;account_jid:string;blocked_at:number|null};
type Challenge={digest:string;workspace_id:string;project_id:string;enrollment_id:string;account_id:string;contact_id:string;identity_version:number;created_at:number;expires_at:number;consumed_at:number|null};
const phone=/^\d{8,15}@s\.whatsapp\.net$/;
const lid=/^\d{5,20}@lid$/;
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const WINDOW=15*60_000;

/** Production composition. The only external evidence source is the authenticated socket callback. */
export class ProductionParticipantAuthorization implements ConsentedRosterSource {
 private readonly db:Database;
 private readonly owner:NonNullable<ProductionTeamCoordinatorHost['dashboardOwner']>;
 private readonly directory:ContactIdentityDirectory;
 private activeIdentityProof:IdentityEvidenceClaim|undefined;
 private activeConsentProof:ConsentEvidence|undefined;
 private policyStore:TeamPolicyStore|undefined;
 private onboardingService:ContactOnboardingService|undefined;
 /**
  * `brandId` names the identity namespace for team bindings. Baileys keeps its own `tc-<account>`
  * namespace; the Meta Cloud host passes the send service's brand so team bindings revalidate at
  * the send fence (#260 slice 3).
  */
 constructor(private readonly host:ProductionTeamCoordinatorHost,identityPath:string,private readonly receivingAccount:()=>string|undefined,
  private readonly options:{brandId?:string}={}){
  if(!host.dashboardOwner||!host.coordinatorId)throw Error('Team owner not provisioned');
  this.owner=host.dashboardOwner;this.db=host.database;
  runMigrations(this.db,'team_coordinator.host.participants',[{version:1,name:'baseline',up:()=>{
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_host_transport_account (
   workspace_id TEXT PRIMARY KEY REFERENCES tc_host_installation(workspace_id),
   account_id TEXT NOT NULL UNIQUE, account_jid TEXT NOT NULL, bound_at INTEGER NOT NULL, blocked_at INTEGER) STRICT`);
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_host_project_policy (
   workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),
   mode TEXT NOT NULL CHECK(mode='shadow'),updated_at INTEGER NOT NULL,
   PRIMARY KEY(workspace_id,project_id),FOREIGN KEY(workspace_id,project_id) REFERENCES tc_host_projects(workspace_id,project_id)) STRICT`);
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_host_consent_challenges (
   digest TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,project_id TEXT NOT NULL,enrollment_id TEXT NOT NULL,
   account_id TEXT NOT NULL,contact_id TEXT NOT NULL,identity_version INTEGER NOT NULL,
   created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,consumed_at INTEGER,
   FOREIGN KEY(workspace_id,project_id) REFERENCES tc_host_projects(workspace_id,project_id)) STRICT`);
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_host_provider_events (
   account_id TEXT NOT NULL,event_digest TEXT NOT NULL,receipt_id TEXT NOT NULL UNIQUE,observed_at INTEGER NOT NULL,kind TEXT NOT NULL,
   PRIMARY KEY(account_id,event_digest)) STRICT`);
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_host_identity_receipts (
   account_id TEXT NOT NULL,contact_id TEXT NOT NULL,identity_version INTEGER NOT NULL,receipt_id TEXT NOT NULL UNIQUE REFERENCES tc_host_provider_events(receipt_id),
   PRIMARY KEY(account_id,contact_id,identity_version)) STRICT`);
  }},{version:2,name:'consent_check_audit',up:()=>{
  // #258 slice 11: every draft-time consent verdict is auditable. Member ids
  // only — no names, phone numbers, or message text ever land here.
  this.db.run(`CREATE TABLE IF NOT EXISTS tc_consent_check_audit (
   id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, member_id TEXT NOT NULL,
   verdict TEXT NOT NULL CHECK (verdict IN ('consented','refused')), reason TEXT,
   context TEXT NOT NULL CHECK (context IN ('draft_admission','draft_release','owner_assignment','assignment_resolution','roster_read')),
   checked_at INTEGER NOT NULL) STRICT`);
  this.db.run('CREATE INDEX IF NOT EXISTS tc_consent_check_audit_scope ON tc_consent_check_audit(workspace_id, project_id, id)');
  }},{version:3,name:'consent_check_audit_owner_partition',up:()=>{
  // #258 slice 12: consent checks are partitioned by owner so one owner's
  // audit never surfaces in another owner's scope. Pre-partition rows belong
  // to the installation's dashboard owner.
  this.db.run('ALTER TABLE tc_consent_check_audit ADD COLUMN owner_id TEXT');
  this.db.run(`UPDATE tc_consent_check_audit SET owner_id=(
   SELECT owner_actor_id FROM tc_host_installation WHERE singleton=1) WHERE owner_id IS NULL`);
  this.db.run('CREATE INDEX IF NOT EXISTS tc_consent_check_audit_owner ON tc_consent_check_audit(workspace_id, project_id, owner_id, id)');
  }},{version:4,name:'consent_check_audit_voice_donor_contexts',up:()=>{
  // ADR-0003: roster-linked voice donors are checked at clone and at every
  // use. SQLite cannot widen a CHECK in place, so the table is rebuilt with
  // its rows, ids and indexes kept.
  this.db.run(`CREATE TABLE tc_consent_check_audit_v4 (
   id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, member_id TEXT NOT NULL,
   verdict TEXT NOT NULL CHECK (verdict IN ('consented','refused')), reason TEXT,
   context TEXT NOT NULL CHECK (context IN ('draft_admission','draft_release','owner_assignment','assignment_resolution','roster_read','voice_donor_clone','voice_donor_use')),
   checked_at INTEGER NOT NULL, owner_id TEXT) STRICT`);
  this.db.run(`INSERT INTO tc_consent_check_audit_v4(id,workspace_id,project_id,member_id,verdict,reason,context,checked_at,owner_id)
   SELECT id,workspace_id,project_id,member_id,verdict,reason,context,checked_at,owner_id FROM tc_consent_check_audit`);
  this.db.run('DROP TABLE tc_consent_check_audit');
  this.db.run('ALTER TABLE tc_consent_check_audit_v4 RENAME TO tc_consent_check_audit');
  this.db.run('CREATE INDEX IF NOT EXISTS tc_consent_check_audit_scope ON tc_consent_check_audit(workspace_id, project_id, id)');
  this.db.run('CREATE INDEX IF NOT EXISTS tc_consent_check_audit_owner ON tc_consent_check_audit(workspace_id, project_id, owner_id, id)');
  }}]);
  this.directory=new ContactIdentityDirectory({dbPath:identityPath,verifyEvidence:claim=>{
   const active=this.activeIdentityProof;
   return !!active&&this.readyAccount()!==undefined&&claim.brandId===active.brandId&&claim.primaryJid===active.primaryJid
    &&claim.relatedJid===active.relatedJid&&claim.source===active.source&&claim.evidenceRef===active.evidenceRef;
  }});
 }
 private account():Account|null{return this.db.query<Account,[string]>('SELECT account_id,account_jid,blocked_at FROM tc_host_transport_account WHERE workspace_id=?').get(this.owner.workspaceId);}
 private readyAccount():Account|undefined{
  if(this.host.status()!=='ready')return undefined;
  const live=this.receivingAccount(),bound=this.account();
  return live&&phone.test(live)&&bound&&bound.blocked_at===null&&bound.account_jid===live?bound:undefined;
 }
 readiness(projectId?:string){
  const live=this.receivingAccount(),bound=this.account();
  const provider=!live||!phone.test(live)?'provider_unavailable':!bound?'binding_required':bound.blocked_at!==null?'identity_conflict':bound.account_jid!==live?'account_mismatch':'ready';
  const policyRevision=projectId?this.revision(projectId):null;
  const policy=policyRevision!==null?'ready':'policy_unavailable';
  return {provider,policy,policyRevision,consent:provider==='ready'?'ready':'unavailable',grants:provider==='ready'&&policy==='ready'?'ready':'unavailable',liveEffects:false as const};
 }
 bind(): 'ready'|'provider_unavailable'|'account_mismatch'{
  const live=this.receivingAccount();
  if(this.host.status()!=='ready'||!live||!phone.test(live))return 'provider_unavailable';
  return sqliteTransaction(this.db,'immediate',()=>{
   const current=this.account();
   if(current)return current.account_jid===live&&current.blocked_at===null?'ready':'account_mismatch';
   this.db.query('INSERT INTO tc_host_transport_account(workspace_id,account_id,account_jid,bound_at) VALUES (?,?,?,?)')
    .run(this.owner.workspaceId,randomUUID(),live,Date.now());
   return 'ready';
  });
 }
 private brand(account:Account){return this.options.brandId??'tc-'+account.account_id;}
 policy():TeamPolicyStore|undefined{
  const account=this.account();
  const coordinatorId=this.host.coordinatorId;
  if(!account||!coordinatorId||this.host.status()!=='ready')return undefined;
  if(!this.policyStore){
   this.policyStore=new TeamPolicyStore(this.db,{workspaceId:this.owner.workspaceId,ownerId:this.owner.actorId,
    coordinatorId,brandId:this.brand(account),transportAccountId:account.account_id},this.directory);
   this.onboardingService=new ContactOnboardingService(this.db,{consentAuthority:{policy:this.policyStore,directory:this.directory,
    canManageProject:this.host.canReadProject,verifyEvidence:e=>this.activeConsentProof!==undefined&&this.readyAccount()?.account_id===e.transportAccountId
     &&JSON.stringify(e)===JSON.stringify(this.activeConsentProof)}});
  }
  return this.policyStore.authority.transportAccountId===account.account_id?this.policyStore:undefined;
 }
 private revision(projectId:string):number|null{
  return this.db.query<{revision:number},[string,string]>('SELECT revision FROM tc_host_project_policy WHERE workspace_id=? AND project_id=? AND mode=\'shadow\'').get(this.owner.workspaceId,projectId)?.revision??null;
 }
 currentPolicyRevision=(scope:TaskScope,db:Database):number|null=>
  scope.workspaceId===this.owner.workspaceId&&this.host.canReadProject({...this.owner,projectId:scope.projectId},db)?this.revision(scope.projectId):null;
 setPolicy(projectId:string,expectedRevision:number):number|undefined{
  return sqliteTransaction(this.db,'immediate',()=>{
   if(!this.host.canReadProject({...this.owner,projectId},this.db))return undefined;
   const current=this.revision(projectId);
   if((current??0)!==expectedRevision||expectedRevision>=Number.MAX_SAFE_INTEGER)throw Error('policy_revision_conflict');
   const revision=expectedRevision+1;
   this.db.query(`INSERT INTO tc_host_project_policy(workspace_id,project_id,revision,mode,updated_at) VALUES (?,?,?,'shadow',?)
     ON CONFLICT(workspace_id,project_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`).run(this.owner.workspaceId,projectId,revision,Date.now());
   return revision;
  });
 }
 private hasIdentityReceipt(accountId:string,contactId:string,version:number):boolean{
  return this.db.query("SELECT 1 FROM tc_host_identity_receipts i JOIN tc_host_provider_events e ON e.receipt_id=i.receipt_id AND e.account_id=i.account_id WHERE i.account_id=? AND i.contact_id=? AND i.identity_version=? AND e.kind='identity'").get(accountId,contactId,version)!==null;
 }
 private participantReason(scope:Pick<TaskScope,'workspaceId'|'projectId'>,id:string):string|null{
  const policy=this.policy(),account=this.readyAccount();
  if(!policy||!account)return 'provider_unavailable';
  const member=policy.readEnrollment(scope,id);
  if(!member?.active)return 'consent_revoked';
  if(member.transportAccountId!==account.account_id||member.binding.brandId!==this.brand(account))return 'identity_changed';
  const proof=this.db.query('SELECT 1 FROM tc_contact_consent_evidence WHERE workspace_id=? AND project_id=? AND contact_id=? AND receipt_id=?')
    .get(scope.workspaceId,scope.projectId,id,member.consentSource);
  if(!proof)return 'consent_unverified';
  try{
   const jid=this.directory.revalidateRecipient(member.binding);
   const identity=this.directory.resolve({brandId:this.brand(account),jid});
   if(!identity?.verified||!this.hasIdentityReceipt(account.account_id,identity.contactId,identity.version))return 'identity_changed';
  }catch{return 'identity_changed'}
  return null;
 }
 participants(projectId:string,after:string){
  const policy=this.policy();
  if(!policy)throw Error('policy_unavailable');
  return sqliteTransaction(this.db,'deferred',()=>{
   if(!this.host.canReadProject({...this.owner,projectId},this.db))return undefined;
   const scope={workspaceId:this.owner.workspaceId,projectId};
   const rows=this.db.query<{member_id:string;display_name:string|null},[string,string,string]>(`
    SELECT e.member_id, r.display_name FROM tc_enrollments e
    LEFT JOIN tc_contact_consent_evidence c ON c.receipt_id=e.consent_ref AND c.workspace_id=e.workspace_id AND c.project_id=e.project_id
    LEFT JOIN tc_contact_enrollments r ON r.enrollment_id=c.enrollment_id AND r.workspace_id=e.workspace_id AND r.project_id=e.project_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.member_id>? AND e.revision=(SELECT MAX(v.revision) FROM tc_enrollments v WHERE v.workspace_id=e.workspace_id AND v.project_id=e.project_id AND v.member_id=e.member_id)
    ORDER BY e.member_id LIMIT 21`).all(scope.workspaceId,projectId,after);
   return {items:rows.slice(0,20).map(row=>{
    const reason=this.participantReason(scope,row.member_id);
    return {memberId:row.member_id,displayName:row.display_name??row.member_id,eligible:reason===null,reason};
   }),nextCursor:rows.length>20?rows[19]?.member_id??null:null};
  });
 }
 /** #258 slice 12: the requesting owner must hold project authority; consent evidence is only read inside that owner's partition. */
 private ownerAuthorized(scope:ConsentedRosterScope):boolean{
  if(scope.workspaceId!==this.owner.workspaceId)return false;
  return this.db.query(`SELECT 1 FROM tc_host_project_authority
   WHERE workspace_id=? AND project_id=? AND actor_id=? AND role='owner' AND revoked_at IS NULL`)
   .get(scope.workspaceId,scope.projectId,scope.ownerId)!==null;
 }
 private insertConsentAudit(scope:ConsentedRosterScope,verdicts:readonly AssigneeVerdict[],context:ConsentCheckContext):void{
  const checkedAt=Date.now();
  const insert=this.db.query('INSERT INTO tc_consent_check_audit(workspace_id,project_id,member_id,verdict,reason,context,checked_at,owner_id) VALUES (?,?,?,?,?,?,?,?)');
  for(const verdict of verdicts)insert.run(scope.workspaceId,scope.projectId,verdict.memberId,verdict.consented?'consented':'refused',verdict.reason,context,checkedAt,scope.ownerId);
 }
 private verdictFor(scope:ConsentedRosterScope,memberId:string):AssigneeVerdict{
  const reason=this.participantReason(scope,memberId);
  const member=reason===null?this.policy()?.readEnrollment(scope,memberId):null;
  return {memberId,consented:reason===null,reason,consentGeneration:member?.consentGeneration??null};
 }
 /** #258 slice 11: verifies each assignee against recorded consent evidence now, inside the caller's transaction. */
 verifyAssignees(scope:ConsentedRosterScope,memberIds:readonly string[],db:Database,context:ConsentCheckContext):AssigneeVerdict[]{
  if(db!==this.db)throw Error('consent_check_database_mismatch');
  if(scope.workspaceId!==this.owner.workspaceId)return memberIds.map(memberId=>({memberId,consented:false,reason:'consent_unverified',consentGeneration:null}));
  // Cross-owner checks refuse without reading the other owner's evidence;
  // the refusal is audited only in the requesting owner's partition.
  const verdicts=this.ownerAuthorized(scope)
   ?memberIds.map(memberId=>this.verdictFor(scope,memberId))
   :memberIds.map(memberId=>({memberId,consented:false,reason:'consent_unverified',consentGeneration:null}));
  if(db.inTransaction)this.insertConsentAudit(scope,verdicts,context);
  else sqliteTransaction(db,'immediate',()=>this.insertConsentAudit(scope,verdicts,context));
  return verdicts;
 }
 /** ADR-0003: checks a voice donor's roster consent in the dashboard owner's partition and audits the verdict. */
 verifyVoiceDonor(link:{workspaceId:string;projectId:string;memberId:string},context:'voice_donor_clone'|'voice_donor_use'):AssigneeVerdict{
  const scope={workspaceId:link.workspaceId,projectId:link.projectId,ownerId:this.owner.actorId};
  return this.verifyAssignees(scope,[link.memberId],this.db,context)[0]??{memberId:link.memberId,consented:false,reason:'consent_unverified',consentGeneration:null};
 }
 recordConsentAudit(scope:ConsentedRosterScope,verdicts:readonly AssigneeVerdict[],context:ConsentCheckContext):void{
  if(scope.workspaceId!==this.owner.workspaceId||verdicts.length===0)return;
  sqliteTransaction(this.db,'immediate',()=>this.insertConsentAudit(scope,verdicts,context));
 }
 consentAudit(scope:ConsentedRosterScope,afterId=0):{items:ConsentAuditEntry[];nextCursor:number|null}{
  if(!this.ownerAuthorized(scope))return {items:[],nextCursor:null};
  const rows=this.db.query<{id:number;member_id:string;verdict:string;reason:string|null;context:ConsentCheckContext;checked_at:number;owner_id:string},[string,string,string,number]>(
   'SELECT id,member_id,verdict,reason,context,checked_at,owner_id FROM tc_consent_check_audit WHERE workspace_id=? AND project_id=? AND owner_id=? AND id>? ORDER BY id LIMIT 51')
   .all(scope.workspaceId,scope.projectId,scope.ownerId,afterId);
  const items=rows.slice(0,50).map(row=>({memberId:row.member_id,verdict:row.verdict==='consented'?'consented' as const:'refused' as const,reason:row.reason,context:row.context,checkedAt:row.checked_at,ownerId:row.owner_id}));
  return {items,nextCursor:rows.length>50?rows[49]?.id??null:null};
 }
 private plannerDisplayName(displayName:string|null,memberId:string):string{
  const name=(displayName??'').trim().slice(0,100);
  return name&&scrubCredentials(name)===name?name:memberId;
 }
 /** Consented-only people for the draft planner, verified and audited at admission time. */
 assignablePeople(scope:ConsentedRosterScope,db:Database):{id:string;displayName:string}[]{
  if(db!==this.db)throw Error('consent_check_database_mismatch');
  if(!this.ownerAuthorized(scope)||!this.policy())return [];
  const rows=this.db.query<{member_id:string;display_name:string|null},[string,string]>(`
   SELECT e.member_id, r.display_name FROM tc_enrollments e
   LEFT JOIN tc_contact_consent_evidence c ON c.receipt_id=e.consent_ref AND c.workspace_id=e.workspace_id AND c.project_id=e.project_id
   LEFT JOIN tc_contact_enrollments r ON r.enrollment_id=c.enrollment_id AND r.workspace_id=e.workspace_id AND r.project_id=e.project_id
   WHERE e.workspace_id=? AND e.project_id=? AND e.revision=(SELECT MAX(v.revision) FROM tc_enrollments v WHERE v.workspace_id=e.workspace_id AND v.project_id=e.project_id AND v.member_id=e.member_id)
   ORDER BY e.member_id LIMIT 100`).all(scope.workspaceId,scope.projectId);
  const verdicts=rows.map(row=>this.verdictFor(scope,row.member_id));
  if(db.inTransaction)this.insertConsentAudit(scope,verdicts,'draft_admission');
  else sqliteTransaction(db,'immediate',()=>this.insertConsentAudit(scope,verdicts,'draft_admission'));
  return rows.filter((_,index)=>verdicts[index]?.consented).slice(0,30)
   .map(row=>({id:row.member_id,displayName:this.plannerDisplayName(row.display_name,row.member_id)}));
 }
 private consentStateFor(reason:string|null):ConsentState{
  switch(reason){
   case null:return 'consented';
   case 'consent_revoked':return 'revoked';
   case 'identity_changed':return 'identity_changed';
   case 'provider_unavailable':return 'provider_unavailable';
   default:return 'consent_unverified';
  }
 }
 /** The full roster surface: consented members plus pending/declined/revoked requests with honest states. */
 roster(scope:ConsentedRosterScope,after:string):{items:ConsentedRosterEntry[];nextCursor:string|null}|undefined{
  if(scope.workspaceId!==this.owner.workspaceId)return undefined;
  return sqliteTransaction(this.db,'deferred',()=>{
   if(!this.ownerAuthorized(scope))return undefined;
   // policy() constructs the onboarding service, whose migrations own the
   // contact-enrollment tables; before any account binds they may not exist.
   const policy=this.policy();
   const hasTable=(name:string)=>this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)!==null;
   const members=!hasTable('tc_enrollments')?[]:this.db.query<{member_id:string;display_name:string|null;revision:number},[string,string,string]>(`
    SELECT e.member_id, r.display_name, e.revision FROM tc_enrollments e
    LEFT JOIN tc_contact_consent_evidence c ON c.receipt_id=e.consent_ref AND c.workspace_id=e.workspace_id AND c.project_id=e.project_id
    LEFT JOIN tc_contact_enrollments r ON r.enrollment_id=c.enrollment_id AND r.workspace_id=e.workspace_id AND r.project_id=e.project_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.member_id>? AND e.revision=(SELECT MAX(v.revision) FROM tc_enrollments v WHERE v.workspace_id=e.workspace_id AND v.project_id=e.project_id AND v.member_id=e.member_id)
    ORDER BY e.member_id LIMIT 51`).all(scope.workspaceId,scope.projectId,after);
   const requests=!hasTable('tc_contact_enrollments')||!hasTable('tc_enrollments')||!hasTable('tc_contact_consent_evidence')
    ?(hasTable('tc_contact_enrollments')?this.db.query<{enrollment_id:string;display_name:string;status:string},[string,string,string]>(
     'SELECT enrollment_id, display_name, status FROM tc_contact_enrollments WHERE workspace_id=? AND project_id=? AND enrollment_id>? ORDER BY enrollment_id LIMIT 51')
     .all(scope.workspaceId,scope.projectId,after):[])
    :this.db.query<{enrollment_id:string;display_name:string;status:string},[string,string,string]>(`
    SELECT r.enrollment_id, r.display_name, r.status FROM tc_contact_enrollments r
    WHERE r.workspace_id=? AND r.project_id=? AND r.enrollment_id>?
    AND NOT EXISTS (SELECT 1 FROM tc_contact_consent_evidence c JOIN tc_enrollments e
     ON e.member_id=c.contact_id AND e.workspace_id=c.workspace_id AND e.project_id=c.project_id
     WHERE c.enrollment_id=r.enrollment_id AND c.workspace_id=r.workspace_id AND c.project_id=r.project_id)
    ORDER BY r.enrollment_id LIMIT 51`).all(scope.workspaceId,scope.projectId,after);
   const entries:ConsentedRosterEntry[]=[
    ...members.map(row=>{
     const reason=this.participantReason(scope,row.member_id);
     const member=policy?.readEnrollment(scope,row.member_id);
     return {ownerId:scope.ownerId,memberId:row.member_id,enrollmentId:null,displayName:row.display_name??row.member_id,
      consentState:this.consentStateFor(reason),assignable:reason===null,reason,
      consentGeneration:member?.consentGeneration??null,revision:row.revision};
    }),
    ...requests.map(row=>({
     ownerId:scope.ownerId,memberId:null,enrollmentId:row.enrollment_id,displayName:row.display_name,
     consentState:(row.status==='pending_consent'?'pending_consent':row.status==='declined'?'declined':row.status==='revoked'?'revoked':'consent_unverified') as ConsentState,
     assignable:false,reason:row.status==='pending_consent'?'pending_consent':row.status,consentGeneration:null,revision:null,
    })),
   ].toSorted((a,b)=>(a.memberId??a.enrollmentId??'').localeCompare(b.memberId??b.enrollmentId??''));
   const items=entries.slice(0,50);
   const last=items.at(-1);
   return {items,nextCursor:entries.length>50&&last?(last.memberId??last.enrollmentId):null};
  });
 }
 summary(scope:{workspaceId:string;ownerId:string}):{available:boolean;consentedMembers:number;ownerId:string}{
  const ownsProject=scope.workspaceId===this.owner.workspaceId&&this.db.query(
   `SELECT 1 FROM tc_host_project_authority WHERE workspace_id=? AND actor_id=? AND role='owner' AND revoked_at IS NULL LIMIT 1`)
   .get(scope.workspaceId,scope.ownerId)!==null;
  const available=ownsProject&&this.policy()!==undefined&&this.readyAccount()!==undefined;
  if(!available)return {available:false,consentedMembers:0,ownerId:scope.ownerId};
  const rows=this.db.query<{project_id:string;member_id:string},[string,string]>(`
   SELECT e.project_id, e.member_id FROM tc_enrollments e
   JOIN tc_host_project_authority a ON a.workspace_id=e.workspace_id AND a.project_id=e.project_id
    AND a.actor_id=? AND a.role='owner' AND a.revoked_at IS NULL
   WHERE e.workspace_id=? AND e.active=1 AND e.revision=(SELECT MAX(v.revision) FROM tc_enrollments v WHERE v.workspace_id=e.workspace_id AND v.project_id=e.project_id AND v.member_id=e.member_id)
   LIMIT 500`).all(scope.ownerId,scope.workspaceId);
  const consentedMembers=rows.filter(row=>this.participantReason({workspaceId:scope.workspaceId,projectId:row.project_id},row.member_id)===null).length;
  return {available:true,consentedMembers,ownerId:scope.ownerId};
 }
 canIssueGrant=(input:GrantCommand,db:Database):boolean=>
  db===this.db&&db.inTransaction&&input.mode==='shadow'&&input.approvedInstructionIds.length===0&&
   input.memberIds.every(id=>this.participantReason(input,id)===null);
 inspectGrant=(grant:Grant,db:Database)=>{
  if(db!==this.db||!db.inTransaction)throw Error('invalid_inspection');
  const now=Date.now(),policy=this.policy();
  let reason:string|null=grant.revokedAt!==null?'grant_revoked':grant.endsAt<=now?'grant_expired':grant.startsAt>now?'grant_not_started':
    this.currentPolicyRevision(grant,db)!==grant.policyRevision?'stale_policy_revision':null;
  if(!reason)for(const consent of grant.memberConsent){
   reason=this.participantReason(grant,consent.memberId);
   if(reason)break;
   const member=policy?.readEnrollment(grant,consent.memberId);
   if(!member||member.consentGeneration!==consent.generation||member.binding.contactId!==consent.contactId){reason='consent_generation_changed';break}
  }
  return {eligible:false as const,grantValid:reason===null,reason:reason??'live_effects_disabled',liveEffects:false as const};
 };
 challenge(projectId:string,enrollmentId:string):{token:string;expiresAt:number;scope:'project_coordination';participantPhone:string;projectName:string;receivingPhone:string}|undefined{
  const account=this.readyAccount(),policy=this.policy();
  if(!account||!policy||!this.onboardingService)throw Error('provider_unavailable');
  const service=this.onboardingService;
  return sqliteTransaction(this.db,'immediate',()=>{
   if(!this.host.canReadProject({...this.owner,projectId},this.db))return undefined;
   const record=service.getEnrollment(this.owner.workspaceId,enrollmentId);
   if(!record||record.projectId!==projectId)return undefined;
   if(record.status!=='pending_consent')throw Error('enrollment_not_pending');
   const identity=this.directory.resolve({brandId:this.brand(account),jid:record.e164.slice(1)+'@s.whatsapp.net'});
   if(!identity?.verified||!this.hasIdentityReceipt(account.account_id,identity.contactId,identity.version))throw Error('identity_unverified');
   const token=randomBytes(32).toString('hex'),now=Date.now(),expiresAt=now+WINDOW;
   this.db.query('UPDATE tc_host_consent_challenges SET consumed_at=? WHERE workspace_id=? AND project_id=? AND enrollment_id=? AND consumed_at IS NULL')
    .run(now,this.owner.workspaceId,projectId,enrollmentId);
   this.db.query('INSERT INTO tc_host_consent_challenges VALUES (?,?,?,?,?,?,?,?,?,NULL)')
    .run(digest(token),this.owner.workspaceId,projectId,enrollmentId,account.account_id,identity.contactId,identity.version,now,expiresAt);
   const project=this.db.query<{name:string},[string,string]>('SELECT name FROM tc_host_projects WHERE workspace_id=? AND project_id=?').get(this.owner.workspaceId,projectId);
   if(!project)throw Error('project_not_found');
   return {token,expiresAt,scope:'project_coordination',participantPhone:record.e164,projectName:project.name,receivingPhone:'+'+account.account_jid.split('@')[0]};
  });
 }
 /** Synchronous after provider validation; no generic reply, task, grant or outbox side effect. */
 accept(event:TeamProviderMessage):void{
  const account=this.readyAccount(),now=Date.now();
  if(!account||event.accountJid!==account.account_jid||!phone.test(event.phoneJid)||event.phoneJid===event.accountJid
    ||(event.lidJid!==null&&!lid.test(event.lidJid))||typeof event.messageId!=='string'||!event.messageId||event.messageId.length>256
    ||!Number.isSafeInteger(event.observedAt)||event.observedAt>now+5000||now-event.observedAt>300000||typeof event.text!=='string')return;
  const policy=this.policy(),service=this.onboardingService;
  if(!policy||!service)return;
  const brandId=this.brand(account),eventDigest=digest(JSON.stringify([event.phoneJid,event.messageId]));
  const consent=/^TC-CONSENT ([a-f0-9]{64}) (GRANT|DECLINE)$/.exec(event.text);
  const revoke=/^TC-REVOKE ([0-9a-f-]{36})$/.exec(event.text);
  if(event.text!=='TC-ID'&&!consent&&!revoke)return;
  sqliteTransaction(this.db,'immediate',()=>{
   if(this.readyAccount()?.account_id!==account.account_id||this.db.query('SELECT 1 FROM tc_host_provider_events WHERE account_id=? AND event_digest=?').get(account.account_id,eventDigest))return;
   const receiptId=randomUUID();
   if(event.lidJid&&this.directory.hasConflictingProviderPair(brandId,event.phoneJid,event.lidJid)){
    this.db.query('UPDATE tc_host_transport_account SET blocked_at=? WHERE workspace_id=?').run(now,this.owner.workspaceId);
    return;
   }
   if(event.text==='TC-ID'){
    // Only an explicit identity probe can change the verified alias graph.
    this.directory.observeAlias({brandId,jid:event.phoneJid});
    const related=event.lidJid;
    if(related){
     this.directory.observeAlias({brandId,jid:related});
     const p=this.directory.resolve({brandId,jid:event.phoneJid}),l=this.directory.resolve({brandId,jid:related});
     if(!p?.verified||!l?.verified||p.contactId!==l.contactId){
      this.activeIdentityProof={brandId,primaryJid:event.phoneJid,relatedJid:related,source:'provider_verified',evidenceRef:receiptId};
      try{this.directory.verifyAliasRelationship(this.activeIdentityProof);}finally{this.activeIdentityProof=undefined;}
     }
    }else if(!this.directory.resolve({brandId,jid:event.phoneJid})?.verified){
     this.activeIdentityProof={brandId,primaryJid:event.phoneJid,relatedJid:event.phoneJid,source:'provider_verified',evidenceRef:receiptId};
     try{this.directory.verifyDirectIdentity({brandId,jid:event.phoneJid,evidenceRef:receiptId});}finally{this.activeIdentityProof=undefined;}
    }
   }else{
    const identity=this.directory.resolve({brandId,jid:event.phoneJid});
    const alias=event.lidJid?this.directory.resolve({brandId,jid:event.lidJid}):identity;
    if(!identity?.verified||!alias?.verified||alias.contactId!==identity.contactId||!this.hasIdentityReceipt(account.account_id,identity.contactId,identity.version))return;
    const consentToken=consent?.[1];
    if(consent&&!consentToken)return;
    const challenge=consentToken?this.db.query<Challenge,[string]>('SELECT * FROM tc_host_consent_challenges WHERE digest=?').get(digest(consentToken)):null;
    if(consent&&(!challenge||challenge.workspace_id!==this.owner.workspaceId||challenge.account_id!==account.account_id
      ||challenge.contact_id!==identity.contactId||challenge.identity_version!==identity.version||challenge.consumed_at!==null
      ||now>=challenge.expires_at||event.observedAt<Math.floor(challenge.created_at/1000)*1000))return;
    const enrollmentId=challenge?.enrollment_id??revoke?.[1];
    if(!enrollmentId)return;
    const record=service.getEnrollment(this.owner.workspaceId,enrollmentId);
    if(!record||record.e164.slice(1)+'@s.whatsapp.net'!==event.phoneJid
      ||(challenge&&challenge.project_id!==record.projectId)||(!challenge&&record.status!=='enrolled'))return;
    const decision=consent?(consent[2]==='GRANT'?'granted':'declined'):'revoked';
    const proof:ConsentEvidence={receiptId,workspaceId:this.owner.workspaceId,projectId:record.projectId,enrollmentId,
     contactId:identity.contactId,jid:identity.jid,identityVersion:identity.version,transportAccountId:account.account_id,
     decision,scope:'project_coordination',method:'participant_message',observedAt:now};
    this.activeConsentProof=proof;
    try{service.recordConsent({workspaceId:this.owner.workspaceId,enrollmentId,decision,evidence:proof});}
    finally{this.activeConsentProof=undefined;}
    if(challenge)this.db.query('UPDATE tc_host_consent_challenges SET consumed_at=? WHERE digest=? AND consumed_at IS NULL').run(now,challenge.digest);
   }
   this.db.query('INSERT INTO tc_host_provider_events VALUES (?,?,?,?,?)').run(account.account_id,eventDigest,receiptId,event.observedAt,event.text==='TC-ID'?'identity':consent?'consent':'revocation');
   if(event.text==='TC-ID'){
    const identity=this.directory.resolve({brandId,jid:event.phoneJid});
    if(!identity?.verified)throw Error('verified_identity_required');
    this.db.query('INSERT OR IGNORE INTO tc_host_identity_receipts(account_id,contact_id,identity_version,receipt_id) VALUES (?,?,?,?)').run(account.account_id,identity.contactId,identity.version,receiptId);
   }
  });
 }
 close(){this.directory.close();}
}

export interface ConsentedRosterOwnerSummary {
 readonly ownerId:string;
 readonly workspaceId:string;
 readonly projects:number;
 /** Active enrolled members in this owner's projects; live consent is verified at draft time, not here. */
 readonly enrolledMembers:number;
 /** Consent-check audit rows recorded under this owner's partition. */
 readonly auditRows:number;
}

/**
 * #258 slice 12 doctor/status read: per-owner roster partitions straight
 * from storage, without constructing the live authorization (no provider
 * account needed). Counts enrolled members only — doctor never claims live
 * consent it did not verify.
 */
export function readConsentedRosterOwnerSummaries(db:Database):ConsentedRosterOwnerSummary[]{
 const hasTable=(name:string)=>db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)!==null;
 if(!hasTable('tc_host_project_authority'))return [];
 const owners=db.query<{workspace_id:string;actor_id:string;projects:number},[]>(
  `SELECT workspace_id, actor_id, COUNT(*) AS projects FROM tc_host_project_authority
   WHERE role='owner' AND revoked_at IS NULL GROUP BY workspace_id, actor_id ORDER BY actor_id LIMIT 100`).all();
 return owners.map(owner=>{
  const enrolledMembers=hasTable('tc_enrollments')?db.query<{n:number},[string,string]>(
   `SELECT COUNT(*) AS n FROM tc_enrollments e
    JOIN tc_host_project_authority a ON a.workspace_id=e.workspace_id AND a.project_id=e.project_id
     AND a.actor_id=? AND a.role='owner' AND a.revoked_at IS NULL
    WHERE e.workspace_id=? AND e.active=1 AND e.revision=(SELECT MAX(v.revision) FROM tc_enrollments v WHERE v.workspace_id=e.workspace_id AND v.project_id=e.project_id AND v.member_id=e.member_id)`)
   .get(owner.actor_id,owner.workspace_id)?.n??0:0;
  const auditRows=hasTable('tc_consent_check_audit')?db.query<{n:number},[string]>(
   'SELECT COUNT(*) AS n FROM tc_consent_check_audit WHERE owner_id=?').get(owner.actor_id)?.n??0:0;
  return {ownerId:owner.actor_id,workspaceId:owner.workspace_id,projects:owner.projects,enrolledMembers,auditRows};
 });
}
