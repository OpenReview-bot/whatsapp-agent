import assert from 'node:assert/strict';
import { afterEach, expect, test } from 'bun:test';
import { VoiceSynthesizer } from '../src/ai/voice-synthesizer';
import { VoiceSampleStore } from '../src/ai/voice-sample-store';
import { randomBytes } from 'node:crypto';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { createApiServer } from '../src/server/api';
import { SSEBroadcaster } from '../src/server/sse';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

/** #258 slice 13: base64 WAV PCM16 mono 24 kHz cloning-sample fixture. */
function cloneWavBase64(seconds: number): string {
  const dataBytes = seconds * 48000;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF',0,'ascii'); buf.writeUInt32LE(36+dataBytes,4); buf.write('WAVE',8,'ascii');
  buf.write('fmt ',12,'ascii'); buf.writeUInt32LE(16,16); buf.writeUInt16LE(1,20); buf.writeUInt16LE(1,22);
  buf.writeUInt32LE(24000,24); buf.writeUInt32LE(48000,28); buf.writeUInt16LE(2,32); buf.writeUInt16LE(16,34);
  buf.write('data',36,'ascii'); buf.writeUInt32LE(dataBytes,40);
  return buf.toString('base64');
}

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
  synth.createDesignedVoice = async (...args) => { calls.push(args); return { provider:'google', providerVoiceId:'voice_test-id', createdBy:'owner', createdAt:'2026-12-20T00:00:00.000Z', consent:{ attested:true, statement:'synthetic-voice-design-v1', attestedAt:'2026-12-20T00:00:00.000Z' } }; };
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const before = deps.moderatorAgent.getPersona();
  const request = (body: unknown) => app.request('/api/persona/voice-design',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  expect((await request({name:'Ahmed',description:''})).status).toBe(400);
  expect((await request({name:'Ahmed',description:'Warm',baseVoice:'https://bad.test'})).status).toBe(400);
  expect(calls).toHaveLength(0);
  expect((await request({name:'Ahmed',description:'Egyptian accent',baseVoice:'Kore'})).status).toBe(400);
  expect(calls).toHaveLength(0);
  const result = await request({name:'Ahmed',description:'Egyptian accent',baseVoice:'Kore',consentAttested:true});
  expect(result.status).toBe(201);
  expect(await result.json()).toEqual({voiceId:'voice_test-id',designed:{provider:'google',providerVoiceId:'voice_test-id',createdBy:'owner',createdAt:'2026-12-20T00:00:00.000Z',consent:{attested:true,statement:'synthetic-voice-design-v1',attestedAt:'2026-12-20T00:00:00.000Z'}}});
  expect(calls).toEqual([['Ahmed','Egyptian accent','Kore',{attested:true,createdBy:'owner'}]]);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('designed voices need consent at creation, ownership at preview, and a record at save (#258 slice 9)', async () => {
  const deps = createTestDeps();
  const synth = new VoiceSynthesizer({
    streaming:false,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    transcode:async(input)=>input,
    fetcher:async()=>Response.json({candidates:[{content:{parts:[{inlineData:{data:Buffer.alloc(44).toString('base64')}}]}}]}),
  });
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const designedRecord = {provider:'google',providerVoiceId:'voice_owned',createdBy:'owner',createdAt:'2026-12-20T00:00:00.000Z',consent:{attested:true,statement:'synthetic-voice-design-v1',attestedAt:'2026-12-20T00:00:00.000Z'}};
  const bareProfile = {id:'d1',name:'Designed',voice:'voice_owned',model:'gemini-3.8-flash-tts',style:'warm',enabled:true};
  const ownedProfile = {...bareProfile,designed:designedRecord};
  const preview = (profile: unknown) => app.request('/api/persona/voice-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'Hello',profile})});
  // A bare designed id is unowned: preview refuses typed, no synthesis.
  const refused = await preview(bareProfile);
  expect(refused.status).toBe(403);
  expect((await refused.json()).code).toBe('unowned_voice');
  // The same voice with its consented record previews fine.
  expect((await preview(ownedProfile)).status).toBe(200);
  // Saving a designed voice without its record is refused; with it, saved.
  const put = (voiceProfiles: unknown) => app.request('/api/persona',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{voiceProfiles}})});
  const saveRefused = await put([bareProfile]);
  expect(saveRefused.status).toBe(400);
  expect((await saveRefused.json()).error).toContain('consent attestation');
  expect((await put([ownedProfile])).status).toBe(200);
  expect(deps.moderatorAgent.getPersona().voiceProfiles?.[0]?.designed?.providerVoiceId).toBe('voice_owned');
});

test('designed-voice lifecycle: revoke stops speech, delete tombstones honestly, erase removes (#258 slice 10)', async () => {
  const deps = createTestDeps();
  let deleteStatus = 200;
  const synth = new VoiceSynthesizer({
    streaming:false,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    transcode:async(input)=>input,
    fetcher:async(url)=> url.includes(':delete')
      ? new Response(null,{status:deleteStatus})
      : Response.json({candidates:[{content:{parts:[{inlineData:{data:Buffer.alloc(44).toString('base64')}}]}}]}),
  });
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const designedRecord = {provider:'google',providerVoiceId:'voice_owned',createdBy:'owner',createdAt:'2026-12-20T00:00:00.000Z',consent:{attested:true,statement:'synthetic-voice-design-v1',attestedAt:'2026-12-20T00:00:00.000Z'}};
  const ownedProfile = {id:'d1',name:'Designed',voice:'voice_owned',model:'gemini-3.8-flash-tts',style:'warm',enabled:true,designed:designedRecord};
  const preset = {id:'p1',name:'Preset',voice:'Kore',model:'gemini-3.8-flash-tts',style:'',enabled:true};
  const put = (voiceProfiles: unknown) => app.request('/api/persona',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{voiceProfiles}})});
  expect((await put([ownedProfile, preset])).status).toBe(200);
  // List surface carries state and usage.
  const listed = await app.request('/api/persona/voice-design');
  expect(listed.status).toBe(200);
  expect((await listed.json()).voices).toEqual([expect.objectContaining({voiceId:'voice_owned',state:'active',synthesisCount:0})]);
  // Unknown ids refuse typed on every lifecycle verb.
  expect((await app.request('/api/persona/voice-design/voice_nope/revoke',{method:'POST'})).status).toBe(404);
  expect((await app.request('/api/persona/voice-design/voice_nope',{method:'DELETE'})).status).toBe(404);
  // Revoke: profile disabled, preview refuses typed consent_revoked.
  const revoked = await app.request('/api/persona/voice-design/voice_owned/revoke',{method:'POST'});
  expect(revoked.status).toBe(200);
  expect((await revoked.json()).state).toBe('consent_revoked');
  const revokedProfile = deps.moderatorAgent.getPersona().voiceProfiles?.find((p)=>p.voice==='voice_owned');
  expect(revokedProfile?.enabled).toBe(false);
  const preview = await app.request('/api/persona/voice-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'Hello',profile:revokedProfile})});
  expect(preview.status).toBe(403);
  expect((await preview.json()).code).toBe('consent_revoked');
  // Provider delete failure: HTTP 200 with the honest pending state.
  deleteStatus = 500;
  const failed = await app.request('/api/persona/voice-design/voice_owned',{method:'DELETE'});
  expect(failed.status).toBe(200);
  expect((await failed.json())).toMatchObject({state:'provider_delete_failed',provider:'failed'});
  // Retry succeeds; erase then removes the profile entirely.
  deleteStatus = 200;
  const erased = await app.request('/api/persona/voice-design/voice_owned?erase=true',{method:'DELETE'});
  expect(erased.status).toBe(200);
  expect((await erased.json())).toMatchObject({state:'deleted',local:'erased',erasurePending:false});
  expect(deps.moderatorAgent.getPersona().voiceProfiles?.some((p)=>p.voice==='voice_owned')).toBe(false);
});

test('voice cloning requires clone consent, validates samples, and discloses synthetic audio (#258 slice 13)', async () => {
  const deps = createTestDeps();
  const voiceCalls: unknown[] = [];
  const synth = new VoiceSynthesizer({
    streaming:false,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    transcode:async(input)=>input,
    fetcher:async(url,init)=>{
      if (url.includes('/voices')) { voiceCalls.push(JSON.parse(typeof init?.body==='string'?init.body:'{}')); return Response.json({id:'voice_cloned'}); }
      return Response.json({candidates:[{content:{parts:[{inlineData:{data:Buffer.alloc(44).toString('base64')}}]}}]});
    },
  });
  const app = createApiServer({...deps,voiceSynthesizer:synth});
  const clone = (body: unknown) => app.request('/api/persona/voice-clone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const valid = {name:'Mine',sourceAudioBase64:cloneWavBase64(30),consentAudioBase64:cloneWavBase64(10),sampleOwnership:'own_voice',consentAttested:true};
  // No attestation: refused before any provider call.
  const noConsent = await clone({...valid,consentAttested:false});
  expect(noConsent.status).toBe(400);
  expect((await noConsent.json()).code).toBe('CLONE_CONSENT_REQUIRED');
  // Donor clone without donor consent: refused (third-party path).
  const donor = await clone({...valid,sampleOwnership:'consented_donor'});
  expect(donor.status).toBe(400);
  expect((await donor.json()).code).toBe('CLONE_CONSENT_REQUIRED');
  // Malformed sample: refused typed, still no provider call.
  const badSample = await clone({...valid,sourceAudioBase64:Buffer.from('not a wav').toString('base64')});
  expect(badSample.status).toBe(400);
  expect((await badSample.json()).code).toBe('sample_invalid');
  expect(voiceCalls).toHaveLength(0);
  // Valid clone: 201 with the clone-consent record and hash-only provenance.
  const created = await clone(valid);
  expect(created.status).toBe(201);
  const createdBody = await created.json();
  expect(createdBody.voiceId).toBe('voice_cloned');
  expect(createdBody.designed.consent.statement).toBe('voice-clone-consent-v1');
  expect(createdBody.designed.clone.samplesRetained).toBe(false);
  expect(createdBody.designed.clone.sourceAudioSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(voiceCalls).toHaveLength(1);
  // Preview of the cloned voice carries synthetic-audio disclosure.
  const clonedProfile = {id:'c1',name:'Mine',voice:'voice_cloned',model:'gemini-3.8-flash-tts',style:'natural',enabled:true,designed:createdBody.designed};
  const preview = await app.request('/api/persona/voice-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'Hello',profile:clonedProfile})});
  expect(preview.status).toBe(200);
  expect(preview.headers.get('X-Synthetic-Audio')).toContain('cloned voice voice_cloned');
  // The cloned profile saves through the same save gate.
  const put = await app.request('/api/persona',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{voiceProfiles:[clonedProfile]}})});
  expect(put.status).toBe(200);
  // List surface names the cloned origin.
  const listed = await app.request('/api/persona/voice-design');
  expect((await listed.json()).voices).toEqual([expect.objectContaining({voiceId:'voice_cloned',origin:'cloned',state:'active'})]);
  // Erase removes the profile and its provenance.
  const erased = await app.request('/api/persona/voice-design/voice_cloned?erase=true',{method:'DELETE'});
  expect(erased.status).toBe(200);
  expect((await erased.json())).toMatchObject({state:'deleted',local:'erased',sampleErasure:'not_retained'});
  expect(deps.moderatorAgent.getPersona().voiceProfiles?.some((p)=>p.voice==='voice_cloned')).toBe(false);
});

test('voice-sample retention, re-clone, and sample erasure (#258 slice 14)', async () => {
  const deps = createTestDeps();
  const voiceCalls: string[] = [];
  const createdIds = ['voice_retained', 'voice_recloned'];
  let createCount = 0;
  const synth = new VoiceSynthesizer({
    streaming:false,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    transcode:async(input)=>input,
    fetcher:async(url)=>{
      if (url.includes(':delete')) { voiceCalls.push('delete'); return new Response(null,{status:200}); }
      if (url.includes('/voices')) { voiceCalls.push('create'); return Response.json({id:createdIds[Math.min(createCount++,1)]}); }
      return Response.json({candidates:[{content:{parts:[{inlineData:{data:Buffer.alloc(44).toString('base64')}}]}}]});
    },
  });
  const valid = {name:'Mine',sourceAudioBase64:cloneWavBase64(30),consentAudioBase64:cloneWavBase64(10),sampleOwnership:'own_voice',consentAttested:true,retainSamples:true,retentionDays:30};
  // Retention without a configured store refuses 503 before any provider call.
  const noStoreApp = createApiServer({...deps,voiceSynthesizer:synth});
  const refused = await noStoreApp.request('/api/persona/voice-clone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(valid)});
  expect(refused.status).toBe(503);
  expect((await refused.json()).code).toBe('sample_store_unavailable');
  expect(voiceCalls).toHaveLength(0);
  // Donor retention without donor retention consent refuses 400.
  const store = new VoiceSampleStore({key:randomBytes(32)});
  const app = createApiServer({...deps,voiceSynthesizer:synth,voiceSampleStore:store});
  const clone = (body: unknown) => app.request('/api/persona/voice-clone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const donorRefused = await clone({...valid,sampleOwnership:'consented_donor',donorConsentAttested:true});
  expect(donorRefused.status).toBe(400);
  expect((await donorRefused.json()).code).toBe('RETENTION_CONSENT_REQUIRED');
  expect(voiceCalls).toHaveLength(0);
  // Retained clone: 201 with retention state stamped on the record.
  const created = await clone(valid);
  expect(created.status).toBe(201);
  const createdBody = await created.json();
  expect(createdBody.retention).toBe('retained');
  expect(createdBody.designed.clone.samplesRetained).toBe(true);
  expect(createdBody.designed.clone.retentionExpiresAt).toBe(createdBody.retentionExpiresAt);
  const profile = {id:'c1',name:'Mine',voice:'voice_retained',model:'gemini-3.8-flash-tts',style:'natural',enabled:true,designed:createdBody.designed};
  const put = await app.request('/api/persona',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:{voiceProfiles:[profile]}})});
  expect(put.status).toBe(200);
  // List surface names the retention state.
  const listed = await app.request('/api/persona/voice-design');
  expect((await listed.json()).voices).toEqual([expect.objectContaining({voiceId:'voice_retained',sampleRetention:expect.objectContaining({retained:true})})]);
  // Re-clone from retained samples: new provider voice, old one deleted.
  const recloned = await app.request('/api/persona/voice-design/voice_retained/reclone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({})});
  expect(recloned.status).toBe(200);
  const reclonedBody = await recloned.json();
  expect(reclonedBody).toMatchObject({voiceId:'voice_recloned',previousVoiceId:'voice_retained',oldProviderDelete:'deleted'});
  expect(deps.moderatorAgent.getPersona().voiceProfiles?.[0]?.voice).toBe('voice_recloned');
  expect(voiceCalls).toEqual(['create','create','delete']);
  // Erase samples only: voice survives, retention claim drops.
  const erased = await app.request('/api/persona/voice-design/voice_recloned/samples',{method:'DELETE'});
  expect(erased.status).toBe(200);
  expect((await erased.json())).toMatchObject({sampleErasure:'erased'});
  expect(deps.moderatorAgent.getPersona().voiceProfiles?.[0]?.designed?.clone?.samplesRetained).toBe(false);
  // Re-clone now refuses: samples are gone.
  const refusedReclone = await app.request('/api/persona/voice-design/voice_recloned/reclone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({})});
  expect(refusedReclone.status).toBe(400);
  expect((await refusedReclone.json()).code).toBe('samples_not_retained');
});

test('AI voiceprint generates a preset and prompt without creating a cloud voice or activating it', async () => {
  const deps = createTestDeps();
  const synth = new VoiceSynthesizer();
  const calls:unknown[] = [];
  synth.createDesignedVoice = async (...args) => {calls.push(args);return { provider:'google', providerVoiceId:'voice_ai-test', createdBy:'owner', createdAt:'2026-12-20T00:00:00.000Z', consent:{ attested:true, statement:'synthetic-voice-design-v1', attestedAt:'2026-12-20T00:00:00.000Z' } };};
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
  for(const [path,body] of [['/api/persona/voice-design',{name:'Advisor',description:'Warm',consentAttested:true}]] as const) {
    const response=await app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({error:'Google Cloud rejected voice creation: project voice-creation quota exhausted or unavailable. Check the Voices API quota before retrying.',code:'VOICE_CREATION_QUOTA'});
  }
  expect(calls).toBe(1);
  expect(deps.moderatorAgent.getPersona()).toEqual(before);
});

test('donor clones linked to a roster member are verified before the provider call (ADR-0003)', async () => {
  const deps = createTestDeps();
  const voiceCalls: unknown[] = [];
  const synth = new VoiceSynthesizer({
    streaming:false,
    authProvider:async()=>({token:'fixture',project:'fixture'}),
    transcode:async(input)=>input,
    fetcher:async(url,init)=>{
      if (url.includes('/voices')) { voiceCalls.push(JSON.parse(typeof init?.body==='string'?init.body:'{}')); return Response.json({id:'voice_donor'}); }
      return Response.json({candidates:[{content:{parts:[{inlineData:{data:Buffer.alloc(44).toString('base64')}}]}}]});
    },
  });
  const verdict = {consented:false,reason:'consent_revoked' as string|null,consentGeneration:null as number|null};
  const slot = {current:{verify:()=>verdict}};
  const app = createApiServer({...deps,voiceSynthesizer:synth,voiceDonorVerifier:slot});
  const clone = (body: unknown) => app.request('/api/persona/voice-clone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const donorRoster = {workspaceId:'ws-1',projectId:'proj-1',memberId:'member-1'};
  const valid = {name:'Donor',sourceAudioBase64:cloneWavBase64(30),consentAudioBase64:cloneWavBase64(10),sampleOwnership:'consented_donor',consentAttested:true,donorConsentAttested:true,donorRoster};
  const malformed = await clone({...valid,donorRoster:{memberId:'member-1'}});
  expect(malformed.status).toBe(400);
  const refused = await clone(valid);
  expect(refused.status).toBe(422);
  expect((await refused.json()).code).toBe('donor_not_consented');
  const noRoster = await createApiServer({...deps,voiceSynthesizer:synth}).request('/api/persona/voice-clone',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(valid)});
  expect(noRoster.status).toBe(503);
  expect((await noRoster.json()).code).toBe('donor_roster_unavailable');
  expect(voiceCalls).toHaveLength(0);
  verdict.consented = true; verdict.reason = null; verdict.consentGeneration = 2;
  const created = await clone(valid);
  expect(created.status).toBe(201);
  expect((await created.json()).designed.clone.donorRoster).toMatchObject({...donorRoster,consentGeneration:2});
});
