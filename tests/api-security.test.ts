import assert from 'node:assert/strict';
import { afterEach, expect, test } from 'bun:test';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

const stores: MemoryStore[] = [];

function createTestDeps(options: { onDisconnect?: () => void } = {}) {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  stores.push(memoryStore);
  const whatsappClient = new WhatsAppSocketClient();
  if (options.onDisconnect) {
    const onDisconnect = options.onDisconnect;
    whatsappClient.disconnect = async () => {
      onDisconnect();
    };
  }
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const sse = new SSEBroadcaster();
  return { memoryStore, whatsappClient, moderatorAgent, sse };
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

test('S02 browser cross-origin mutation from untrusted origin is rejected before any socket operation', async () => {
  let disconnects = 0;
  const app = createApiServer(createTestDeps({ onDisconnect: () => { disconnects++; } }));
  const evil = await app.request('/api/disconnect', { method: 'POST', headers: { origin: 'https://malicious.example' } });
  expect(evil.status).toBe(403);
  expect(disconnects).toBe(0);
  const safe = await app.request('/api/disconnect', { method: 'POST', headers: { origin: 'http://localhost:5173' } });
  expect(safe.status).toBe(200);
  expect(disconnects).toBe(1);
});

test('S02 dashboard mutations accept their actual same-origin host and port', async () => {
  let disconnects = 0;
  const app = createApiServer(createTestDeps({ onDisconnect: () => { disconnects++; } }));
  const sameOrigin = await app.request('http://127.0.0.1:4305/api/disconnect', {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1:4305' }
  });
  expect(sameOrigin.status).toBe(200);
  expect(disconnects).toBe(1);
  const foreignOrigin = await app.request('http://127.0.0.1:4305/api/disconnect', {
    method: 'POST',
    headers: { origin: 'https://unknown.example' }
  });
  expect(foreignOrigin.status).toBe(403);
  expect(disconnects).toBe(1);
});

test('memory graph HTTP accepts a finite asOf and rejects malformed values', async () => {
  const deps = createTestDeps();
  const em = deps.memoryStore.getEnterpriseMemoryStore();
  const scopeId = '201000000001@s.whatsapp.net';
  const source = em.upsertEntity({ scopeId, name: 'Person', now: 100 });
  const target = em.upsertEntity({ scopeId, name: 'Later', now: 300 });
  em.addRelationship({ scopeId, sourceEntityId: source.id, targetEntityId: target.id, relation: 'works_at', validFrom: 300 });
  const app = createApiServer(deps);
  const base = '/api/chats/' + encodeURIComponent(scopeId) + '/memory-graph?query=Person';
  const response = await app.request(base + '&asOf=200');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ graph: { relationships: [] } });
  const effective = await app.request(base + '&asOf=400');
  expect(await effective.json()).toMatchObject({ graph: { relationships: [expect.objectContaining({ targetEntityId: target.id })] } });
  const previouslyKnown = await app.request(base + '&asOf=400&knownAt=0');
  expect(previouslyKnown.status).toBe(200);
  expect(await previouslyKnown.json()).toMatchObject({ graph: { relationships: [] } });
  for (const bad of ['', 'NaN', 'Infinity', 'abc', '%20']) {
    expect((await app.request(base + '&knownAt=' + bad)).status).toBe(400);
  }
  for (const bad of ['', 'NaN', 'Infinity', 'abc', '%20']) {
    expect((await app.request(base + '&asOf=' + bad)).status).toBe(400);
  }
});

test('GET /api/funnel/methods does not leak target credentials', async () => {
  const { FableFunnelEngine } = await import('../src/funnel/engine');
  const { FunnelRegistry } = await import('../src/funnel/registry');
  const registry = new FunnelRegistry();
  registry.registerMethod({
    method: 'm',
    description: 'test',
    mode: 'FIRST_SUCCESS',
    timeoutMs: 5000,
    targets: [{ id: 't', name: 't', url: 'https://x.example', authHeader: 'Bearer SECRET-TOKEN', headers: { 'x-key': 'SECRET-HDR' }, enabled: true }]
  });
  const app = createApiServer({
    ...createTestDeps(),
    funnelEngine: new FableFunnelEngine({ registry }),
    dashboardToken: 'owner-token-owner-token-1234'
  });
  // #446: unauthenticated reads are refused outright, not just stripped.
  const unauth = await app.request('/api/funnel/methods');
  expect(unauth.status).toBe(401);
  expect(await unauth.text()).not.toContain('x.example');
  const res = await app.request('/api/funnel/methods', {
    headers: { Authorization: 'Bearer owner-token-owner-token-1234' }
  });
  const text = await res.text();
  expect(res.status).toBe(200);
  expect(text).not.toContain('SECRET-TOKEN');
  expect(text).not.toContain('SECRET-HDR');
  expect(JSON.parse(text).methods[0].targets[0].hasAuthHeader).toBe(true);
});

test('GET /api/funnel/methods tolerates a method registered without targets', async () => {
  const { FableFunnelEngine } = await import('../src/funnel/engine');
  const { FunnelRegistry } = await import('../src/funnel/registry');
  const registry = new FunnelRegistry({ apiKeys: ['bare-key'] });
  registry.registerMethod({
    method: 'bare',
    description: '',
    mode: 'FIRST_SUCCESS',
    timeoutMs: 1000,
    targets: []
  });
  const bareMethod = registry.getMethod('bare');
  assert(bareMethod);
  assert(Reflect.deleteProperty(bareMethod, 'targets'));
  const app = createApiServer({
    ...createTestDeps(),
    funnelEngine: new FableFunnelEngine({ registry })
  });
  const res = await app.request('/api/funnel/methods', { headers: { 'X-API-Key': 'bare-key' } });
  expect(res.status).toBe(200);
  expect(JSON.parse(await res.text()).methods[0].targets).toEqual([]);
});

test('fold listing rejects unsupported tier values instead of querying an invalid tier', async () => {
  const app = createApiServer(createTestDeps());
  for (const tier of ['0', '4', 'NaN', '1.5']) {
    expect((await app.request('/api/chats/contact/folds?tier=' + tier)).status).toBe(400);
  }
  expect((await app.request('/api/chats/contact/folds?tier=1')).status).toBe(200);
});

test('conversation style rejects unsupported values without mutating saved preference', async () => {
  const deps = createTestDeps();
  const app = createApiServer(deps);
  const request = (style: unknown) => app.request('/api/chats/contact/style', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ style })
  });
  expect((await request('playful')).status).toBe(200);
  for (const style of ['unsupported', 123, { value: 'casual' }]) {
    expect((await request(style)).status).toBe(400);
    expect(deps.memoryStore.getChatStyle('contact')).toBe('playful');
  }
});

test('persona update validates the whole request before applying any configuration', async () => {
  const deps = createTestDeps();
  const app = createApiServer(deps);
  const before = deps.moderatorAgent.getPersona();
  const res = await app.request('/api/persona', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{name:'Changed',minConfidence:2},policy:{minConfidence:0.5}})});
  expect(res.status).toBe(400);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('persona settings survive recreation of the moderator', async () => {
  const deps = createTestDeps();
  const app = createApiServer(deps);
  const res = await app.request('/api/persona',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{name:'Support assistant',language:'en',minConfidence:0.95,rules:['Confirm stock before promising']}})});
  expect(res.status).toBe(200);
  const recreated = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({apiKey:'test-key'})),deps.memoryStore);
  expect(recreated.getPersona()).toMatchObject({name:'Support assistant',language:'en',minConfidence:0.95,rules:['Confirm stock before promising']});
});

test('customer knowledge sharing fields require a verified dashboard owner', async () => {
  const deps = createTestDeps();
  const app = createApiServer(deps);
  const before = deps.moderatorAgent.getPersona();
  const response = await app.request('/api/persona', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ persona: {
      consultBeforeReply: true, knowledgeMode: 'direct_read',
      customerKnowledgeSources: [{ sourceId: 'a'.repeat(64), versionId: '10000000-0000-4000-8000-000000000001' }],
    } }),
  });
  expect(response.status).toBe(401);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('unauthenticated callers cannot modify persona.claimGate via PUT /api/persona', async () => {
  const deps = createTestDeps();
  const app = createApiServer(deps);
  const res = await app.request('/api/persona', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ persona: { claimGate: 'warn_only' } })
  });
  expect(res.status).toBe(401);
  expect(deps.moderatorAgent.getPersona().claimGate).not.toBe('warn_only');
});

test('voice preview validates input and returns audio without changing the persona', async () => {
  const deps = createTestDeps();
  const synth = new VoiceSynthesizer();
  let calls = 0;
  const audio = Buffer.from(await Bun.file(new URL('./fixtures/valid-silence-opus.ogg',import.meta.url)).arrayBuffer());
  synth.synthesizeVoice = async () => { calls++; return audio; };
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const before = deps.moderatorAgent.getPersona();
  const profile = {id:'preview',name:'Preview',voice:'Kore',model:'gemini-3.8-flash-tts',style:'warm',enabled:true};
  const request = (body: unknown) => app.request('/api/persona/voice-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  expect((await request({text:'',profile})).status).toBe(400);
  expect((await request({text:'x'.repeat(10000),profile})).status).toBe(413);
  expect(calls).toBe(0);
  const result = await request({text:'Hello',profile});
  expect(result.status).toBe(200);
  expect(result.headers.get('Content-Type')).toBe('audio/ogg');
  expect(Buffer.from(await result.arrayBuffer())).toEqual(audio);
  expect(calls).toBe(1);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('voice design returns a stored ID without applying unsaved persona changes', async () => {
  const deps = createTestDeps();
  const synth = new VoiceSynthesizer();
  const calls:unknown[] = [];
  synth.createDesignedVoice = async (...args) => { calls.push(args); return 'voice_test-id'; };
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const before = deps.moderatorAgent.getPersona();
  const request = (body: unknown) => app.request('/api/persona/voice-design',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  expect((await request({name:'Ahmed',description:''})).status).toBe(400);
  expect((await request({name:'Ahmed',description:'Warm',baseVoice:'https://bad.test'})).status).toBe(400);
  expect(calls).toHaveLength(0);
  const result = await request({name:'Ahmed',description:'Egyptian accent',baseVoice:'Kore'});
  expect(result.status).toBe(201);
  expect(await result.json()).toEqual({voiceId:'voice_test-id'});
  expect(calls).toEqual([['Ahmed','Egyptian accent','Kore']]);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('AI voiceprint generates a preset and prompt without creating a cloud voice or activating it', async () => {
  const deps = createTestDeps();
  const synth = new VoiceSynthesizer();
  const calls:unknown[] = [];
  synth.createDesignedVoice = async (...args) => {calls.push(args);return 'voice_ai-test';};
  const app=createApiServer({...deps,voiceSynthesizer:synth,voiceDesignPlanner:async()=>({name:'Cairo advisor',voice:'Kore',style:'Measured pace'})});
  const before=deps.moderatorAgent.getPersona();
  const request=(description:string)=>app.request('/api/persona/voice-design/ai',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({description})});
  expect((await request('')).status).toBe(400);
  const res=await request('عايز صوت مصري هادي');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({voice:'Kore',name:'Cairo advisor',style:'Measured pace'});
  expect(calls).toEqual([]);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('voice creation reports provider quota rejection distinctly without retry or activation', async () => {
  const deps=createTestDeps();
  let calls=0;
  const synth=new VoiceSynthesizer({
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    fetcher:async()=>{calls++;return Response.json({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'Private project details'}},{status:429});}
  });
  const app=createApiServer({...deps,voiceSynthesizer:synth,voiceDesignPlanner:async()=>({name:'Advisor',voice:'Kore',style:'Friendly'})});
  const before=deps.moderatorAgent.getPersona();
  for(const [path,body] of [['/api/persona/voice-design',{name:'Advisor',description:'Warm'}]] as const) {
    const response=await app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({error:'Google Cloud rejected voice creation: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'});
  }
  expect(calls).toBe(1);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});
