import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFableWhatsAppAgent } from '../../src/index';

const prefix = '/api/team-coordinator/v1';
const token = crypto.randomUUID();
type Agent = Awaited<ReturnType<typeof createFableWhatsAppAgent>>;
async function login(agent: Agent) {
  const response = await agent.app.request('/api/auth/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token })
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('Expected owner session');
  return { cookie };
}
function post(agent: Agent, path: string, body: unknown, headers: Record<string, string> = {}) {
  return agent.app.request(prefix + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
}
async function stop(agent: Agent) {
  agent.burstAccumulator.destroy();
  try { await agent.shutdown(); } finally { agent.unregisterLifecycle(); }
}

test('normal runtime is explicitly provisioned by a verified owner, persists across restart, and fences project access', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-tc-production-host-'));
  const options = { dataDir, autoConnect: false, runtimeProfile: 'CORE_MINIMAL', dashboardToken: token };
  let agent: Agent | undefined;
  try {
    agent = await createFableWhatsAppAgent({ ...options, dashboardToken: '' });
    expect(await (await agent.app.request(prefix + '/host/status')).json()).toEqual({ state: 'authentication_required' });
    expect((await post(agent, '/host/setup', { confirm: true })).status).toBe(401);
    expect((await agent.app.request(prefix + '/context')).status).toBe(503);
    await stop(agent); agent = undefined;

    agent = await createFableWhatsAppAgent(options);
    expect((await agent.app.request(prefix + '/host/status')).status).toBe(401);
    const owner = await login(agent);
    expect(await (await agent.app.request(prefix + '/host/status', { headers: owner })).json()).toEqual({ state: 'setup_required' });
    expect((await agent.app.request(prefix + '/context', { headers: owner })).status).toBe(503);
    expect((await post(agent, '/host/setup', { confirm: true }, { authorization: 'Bearer ' + token })).status).toBe(401);
    expect((await post(agent, '/host/setup', { confirm: true, actorId: crypto.randomUUID() }, owner)).status).toBe(400);
    expect((await post(agent, '/host/setup', { confirm: true }, { ...owner, origin: 'https://untrusted.example' })).status).toBe(403);
    expect((await post(agent, '/host/setup', { confirm: true }, owner)).status).toBe(201);
    expect(await (await agent.app.request(prefix + '/host/status', { headers: owner })).json()).toEqual({ state: 'restart_required' });
    expect((await post(agent, '/host/setup', { confirm: true }, owner)).status).toBe(200);
    const dbPath = join(dataDir, 'fable_whatsapp.db');
    const before = new Database(dbPath, { readonly: true });
    const identity = before.query<{installation_id:string;workspace_id:string;owner_actor_id:string},[]>('SELECT installation_id, workspace_id, owner_actor_id FROM tc_host_installation').get();
    if(!identity)throw Error('Expected installation');
    expect(identity.workspace_id).toBeTruthy();
    expect(before.query('SELECT * FROM tc_projects').all()).toEqual([]);
    before.close();
    await stop(agent); agent = undefined;

    agent = await createFableWhatsAppAgent(options);
    expect((await agent.app.request(prefix + '/context', { headers: owner })).status).toBe(401);
    const session = await login(agent);
    expect(await (await agent.app.request(prefix + '/host/status', { headers: session })).json()).toEqual({ state: 'ready' });
    const context = await agent.app.request(prefix + '/context', { headers: session });
    expect(context.status).toBe(200);
    expect((await context.json()).workspaceId).toBe(identity.workspace_id);
    expect(await (await agent.app.request(prefix + '/projects', { headers: session })).json()).toEqual({ projects: [], nextCursor: null });
    const request = { name: 'Synthetic project', requestId: crypto.randomUUID() };
    expect((await post(agent, '/host/projects', request)).status).toBe(401);
    expect((await post(agent, '/host/projects', request, { authorization: 'Bearer ' + token })).status).toBe(401);
    expect((await post(agent, '/host/projects', { ...request, workspaceId: crypto.randomUUID() }, session)).status).toBe(400);
    const created = await post(agent, '/host/projects', request, session);
    expect(created.status).toBe(201);
    const project = await created.json();
    expect(project.name).toBe(request.name);
    expect(await (await post(agent, '/host/projects', request, session)).json()).toEqual(project);
    expect((await post(agent, '/host/projects', { ...request, name: 'Different' }, session)).status).toBe(409);
    expect(await (await agent.app.request(prefix + '/projects', { headers: session })).json()).toEqual({ projects: [project], nextCursor: null });
    expect((await agent.app.request(prefix + '/digest?projectId=' + project.id, { headers: session })).status).toBe(200);
    // #258 slice 5: the production host mounts the draft slot, so propose is
    // an authenticated surface (401 without a session, 404 for a foreign
    // project) instead of the unmounted 503.
    expect((await post(agent, '/objectives/propose', { projectId: project.id, requestId: crypto.randomUUID(), brief: 'Draft this' })).status).toBe(401);
    expect((await post(agent, '/objectives/propose', { projectId: crypto.randomUUID(), requestId: crypto.randomUUID(), brief: 'Draft this' }, session)).status).toBe(404);
    expect((await agent.app.request(prefix + '/digest?projectId=' + crypto.randomUUID(), { headers: session })).status).toBe(404);
    const verification = new Database(dbPath);
    try {
      expect(verification.query('SELECT installation_id, workspace_id, owner_actor_id FROM tc_host_installation').get()).toEqual(identity);
      expect(verification.query('SELECT * FROM tc_projects').all()).toHaveLength(1);
      expect(verification.query('SELECT role FROM tc_host_project_authority WHERE workspace_id=? AND project_id=? AND actor_id=?').get(identity.workspace_id, project.id, identity.owner_actor_id)).toEqual({ role: 'owner' });
      expect(verification.query('SELECT * FROM tc_outbox').all()).toEqual([]);
      verification.query('UPDATE tc_host_project_authority SET revoked_at=? WHERE project_id=?').run(Date.now(), project.id);
      expect((await agent.app.request(prefix + '/digest?projectId=' + project.id, { headers: session })).status).toBe(404);
      expect(await (await agent.app.request(prefix + '/projects', { headers: session })).json()).toEqual({ projects: [], nextCursor: null });
      expect((await post(agent, '/host/projects', request, session)).status).toBe(409);
    } finally { verification.close(); }
  } finally {
    if (agent) await stop(agent);
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);

test('a running host fails closed if its persisted installation is replaced or removed', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-tc-identity-fence-'));
  const options = { dataDir, autoConnect: false, runtimeProfile: 'CORE_MINIMAL', dashboardToken: token };
  let agent: Agent | undefined;
  try {
    agent = await createFableWhatsAppAgent(options);
    expect((await post(agent, '/host/setup', { confirm: true }, await login(agent))).status).toBe(201);
    await stop(agent); agent = undefined;
    agent = await createFableWhatsAppAgent(options);
    const session = await login(agent);
    const db = new Database(join(dataDir, 'fable_whatsapp.db'));
    try {
      db.query('UPDATE tc_host_installation SET installation_id=?').run(crypto.randomUUID());
      expect((await agent.app.request(prefix + '/context', { headers: session })).status).toBe(503);
      expect((await agent.app.request(prefix + '/host/status', { headers: session })).status).toBe(503);
      db.exec('DELETE FROM tc_host_installation');
      expect((await post(agent, '/host/setup', { confirm: true }, session)).status).toBe(503);
      expect(db.query('SELECT * FROM tc_host_installation').all()).toEqual([]);
    } finally { db.close(); }
  } finally {
    if (agent) await stop(agent);
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);

test('production owner can record only pending enrollment requests, without any participant or outbound grant', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wa-tc-enrollment-host-'));
  const options = { dataDir, autoConnect: false, runtimeProfile: 'CORE_MINIMAL', dashboardToken: token };
  let agent: Agent | undefined;
  try {
    agent = await createFableWhatsAppAgent(options);
    expect((await post(agent, '/host/setup', { confirm: true }, await login(agent))).status).toBe(201);
    await stop(agent); agent = undefined;
    agent = await createFableWhatsAppAgent(options);
    const session = await login(agent);
    const project = await (await post(agent, '/host/projects', { name: 'QA enrollment', requestId: crypto.randomUUID() }, session)).json();
    const body = {projectId: project.id, displayName:'QA participant', phone:'+12025550123', role:'Designer', zone:'UTC'};
    expect((await post(agent, '/enrollment-requests', body, { authorization: 'Bearer ' + token })).status).toBe(401);
    expect((await post(agent, '/enrollment-requests', {...body, projectId:crypto.randomUUID()}, session)).status).toBe(404);
    expect((await post(agent, '/enrollment-requests', {...body, consent:true}, session)).status).toBe(400);
    expect((await post(agent, '/enrollment-requests', body, {...session, origin:'https://untrusted.example'})).status).toBe(403);
    const created = await post(agent, '/enrollment-requests', body, session);
    expect(created.status).toBe(201);
    const item = await created.json();
    expect(item.status).toBe('pending_consent');
    expect((await post(agent, '/enrollment-requests', body, session)).status).toBe(409);
    await stop(agent); agent = undefined;
    agent = await createFableWhatsAppAgent(options);
    const renewed = await login(agent);
    expect(await (await agent.app.request(prefix+'/enrollment-requests?projectId='+project.id,{headers:renewed})).json()).toMatchObject({items:[{enrollmentId:item.enrollmentId,status:'pending_consent'}]});
    expect((await post(agent, '/enrollment-requests/'+item.enrollmentId+'/cancel',{projectId:project.id},renewed)).status).toBe(200);
    const db = new Database(join(dataDir,'fable_whatsapp.db'),{readonly:true});
    try {
      expect(db.query('SELECT status FROM tc_contact_enrollments').all()).toEqual([{status:'revoked'}]);
      expect(db.query('SELECT count(*) AS n FROM tc_outbox').get()).toEqual({n:0});
      expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('tc_enrollments','tc_grants')").all()).toEqual([]);
    } finally {db.close();}
  } finally {if(agent)await stop(agent);rmSync(dataDir,{recursive:true,force:true});}
},30000);

test('persisted coordinator principal survives migration and restart without implying transport authority', async () => {
  const dataDir=mkdtempSync(join(tmpdir(),'wa-tc-coordinator-identity-'));
  const options={dataDir,autoConnect:false,runtimeProfile:'CORE_MINIMAL',dashboardToken:token};
  let agent:Agent|undefined;
  try {
    agent=await createFableWhatsAppAgent(options);
    expect((await post(agent,'/host/setup',{confirm:true},await login(agent))).status).toBe(201);
    await stop(agent);agent=undefined;
    const path=join(dataDir,'fable_whatsapp.db');
    const db=new Database(path);
    try {
      // Simulate a provisioned Phase 1 database, with no new coordinator principal yet.
      db.exec('DROP TABLE IF EXISTS tc_host_coordinator_identity; DELETE FROM tc_host_migrations WHERE version>1');
    } finally {db.close();}
    agent=await createFableWhatsAppAgent(options);
    const session=await login(agent);
    expect((await agent.app.request(prefix+'/context',{headers:session})).status).toBe(200);
    const check=new Database(path);
    let principal:{installation_id:string;coordinator_id:string}|null;
    try {
      principal=check.query<{installation_id:string;coordinator_id:string},[]>('SELECT installation_id,coordinator_id FROM tc_host_coordinator_identity').get();
      if(!principal)throw Error('Expected coordinator principal');
      expect(principal).toMatchObject({coordinator_id:expect.any(String)});
      const identity=check.query<{installation_id:string;owner_actor_id:string},[]>('SELECT installation_id,owner_actor_id FROM tc_host_installation').get();
      if(!identity)throw Error('Expected installation');
      expect(principal).toMatchObject({installation_id:identity.installation_id});
      expect(principal.coordinator_id).not.toBe(identity.owner_actor_id);
      expect(check.query('SELECT count(*) AS n FROM tc_outbox').get()).toEqual({n:0});
    } finally {check.close();}
    await stop(agent);agent=undefined;
    agent=await createFableWhatsAppAgent(options);
    const next=await login(agent);
    const verify=new Database(path);
    try {
      expect(verify.query('SELECT installation_id,coordinator_id FROM tc_host_coordinator_identity').get()).toEqual(principal);
      verify.query('UPDATE tc_host_coordinator_identity SET coordinator_id=?').run(crypto.randomUUID());
      expect((await agent.app.request(prefix+'/context',{headers:next})).status).toBe(503);
      const status=await agent.app.request(prefix+'/host/status',{headers:next});
      expect(status.status).toBe(503);
      expect(await status.json()).toMatchObject({state:'storage_integrity_failure'});
    } finally {verify.close();}
  } finally {if(agent)await stop(agent);rmSync(dataDir,{recursive:true,force:true});}
},30000);
