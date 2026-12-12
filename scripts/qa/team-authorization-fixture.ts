// Isolated QA only: actual application entry point, synthetic provider socket, no outbound calls.
import {createFableWhatsAppAgent} from '../../src/index';
import {FakeSocketEvents} from '../../tests/fixtures/fake-socket-events';
import type {WhatsAppSocketPort} from '../../src/transport/whatsapp-socket';
import {TeamCoordinatorRepository} from '../../src/agent/team-coordinator/repository';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { openDatabase } from '../../src/persistence/sqlite/datastore';
import { DATA_FILES } from '../../src/persistence/sqlite/data-files';
const dataDir=mkdtempSync(join(tmpdir(),'tc-auth-browser-')),token=crypto.randomUUID();
const account='12025550100@s.whatsapp.net',phone='12025550123@s.whatsapp.net',lid='123456789@lid';
let ev=new FakeSocketEvents(),sends=0;
const options={dataDir,autoConnect:false,runtimeProfile:'CORE_MINIMAL' as const,dashboardToken:token,
 baileys:{socketFactory:():WhatsAppSocketPort=>({ev,user:{id:account},authState:{creds:{registered:true}},
 end:async()=>{},sendMessage:async()=>{sends++;throw Error('Outbound forbidden in fixture')},sendPresenceUpdate:async()=>{},requestPairingCode:async()=>{throw Error('Pairing forbidden in fixture')},
 signalRepository:{lidMapping:{getPNForLID:async value=>value===lid?phone:null,getLIDForPN:async value=>value===phone?lid:null}}}),
 authStateFactory:async()=>({state:{creds:{registered:true}},saveCreds:async()=>{}}),versionProvider:async()=>({version:[2,3000,0] as [number,number,number]})}};
let agent=await createFableWhatsAppAgent(options);
async function stop(){agent.burstAccumulator.destroy();try{await agent.shutdown()}finally{agent.unregisterLifecycle()}}
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
 const path=new URL(req.url).pathname;
 if(path==='/__team_auth_fixture'&&req.method==='GET')return Response.json({fixture:'tc-auth-browser-qa',token});
 if(path.startsWith('/__team_auth_fixture/')){
  if(req.headers.get('x-qa-token')!==token)return new Response(null,{status:403});
  if(path.endsWith('/restart')&&req.method==='POST'){await stop();ev=new FakeSocketEvents();agent=await createFableWhatsAppAgent(options);return Response.json({ok:true})}
  if(path.endsWith('/connect')&&req.method==='POST'){if(!agent.whatsappClient)return new Response(null,{status:500});await agent.whatsappClient.start();await ev.emit('connection.update',{connection:'open'});return Response.json({ok:true})}
  if(path.endsWith('/event')&&req.method==='POST'){
   const raw:unknown=await req.json();
   if(typeof raw!=='object'||raw===null||!('text' in raw)||typeof raw.text!=='string')return new Response(null,{status:400});
   const data={text:raw.text};
   if(!/^(TC-ID|TC-CONSENT [a-f0-9]{64} (GRANT|DECLINE)|TC-REVOKE [a-f0-9-]{36})$/.test(data.text))return new Response(null,{status:400});
   await ev.emit('messages.upsert',{type:'notify',messages:[{key:{id:crypto.randomUUID(),remoteJid:lid,fromMe:false,remoteJidAlt:phone},messageTimestamp:Math.floor(Date.now()/1000),message:{conversation:data.text}}]});
   return Response.json({ok:true});
  }
  const db=openDatabase(join(dataDir,DATA_FILES.main.file),{foreignKeys:true});
  try{
   if(path.endsWith('/objective')&&req.method==='POST'){
    const project=db.query<{workspace_id:string;project_id:string},[]>('SELECT workspace_id,project_id FROM tc_host_projects').get();
    if(!project)return new Response(null,{status:409});
    const objectiveId=crypto.randomUUID();new TeamCoordinatorRepository(db).createObjective({workspaceId:project.workspace_id,projectId:project.project_id,objectiveId});
    return Response.json({objectiveId});
   }
   if(path.endsWith('/verify')&&req.method==='GET'){
    return Response.json({requests:db.query('SELECT enrollment_id,status FROM tc_contact_enrollments').all(),enrollments:db.query('SELECT active,revision FROM tc_enrollments ORDER BY revision').all(),grants:db.query<{revision:number;record_json:string},[]>('SELECT revision,record_json FROM tc_grants ORDER BY revision').all().map(x=>{const parsed:unknown=JSON.parse(x.record_json);const revokedAt=typeof parsed==='object'&&parsed!==null&&'revokedAt' in parsed?parsed.revokedAt:null;return {revision:x.revision,revoked:revokedAt!==null}}),evidence:db.query('SELECT count(*) AS n FROM tc_contact_consent_evidence').get(),outbox:db.query('SELECT count(*) AS n FROM tc_outbox').get(),sends});
   }
  }finally{db.close()}
  return new Response(null,{status:404});
 }
 return agent.app.fetch(req);
}});
console.log('FIXTURE_PORT='+server.port);
process.once('SIGTERM',()=>{void (async()=>{await server.stop(true);await stop();rmSync(dataDir,{recursive:true,force:true});process.exit(0)})()});
