import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { isRecord } from '../src/mcp/records';
import { BroadcastComposer } from '../src/agent/broadcast-composer';
import { BroadcastOrchestrator } from '../src/agent/broadcast-orchestrator';
import { registerBroadcastTools } from '../src/agent/broadcast-tools';
import { ActionJournal, ToolRegistry } from '../src/agent/tools';
import { BroadcastStore } from '../src/domain/broadcast-store';
import { MemoryStore } from '../src/domain/memory-store';
import { registerBroadcastRoutes } from '../src/server/broadcast-routes';
import { MetaCloudApi } from '../src/transport/meta-cloud-api';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function templateBodyParams(bodies: Array<Record<string, unknown>>, to: string): string[] {
  const payload = bodies.find((body) => body.to === to);
  if (!payload || !isRecord(payload.template) || !Array.isArray(payload.template.components)) {
    throw new Error(`Expected a template payload for ${to}`);
  }
  const bodyComponent = payload.template.components.find(
    (component) => isRecord(component) && component.type === 'body'
  );
  if (!isRecord(bodyComponent) || !Array.isArray(bodyComponent.parameters)) {
    throw new Error(`Expected body parameters for ${to}`);
  }
  return bodyComponent.parameters.map((parameter) => {
    if (!isRecord(parameter) || typeof parameter.text !== 'string') throw new Error('Expected text parameters');
    return parameter.text;
  });
}

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error instanceof Error ? error.message : String(error)).toMatch(pattern);
    return;
  }
  throw new Error(`Expected rejection matching ${pattern}`);
}

function seedConnectedChat(store: MemoryStore, chatId: string, name: string, lastInboundAtMs: number) {
  store.saveChat({
    id: chatId,
    name,
    phoneNumber: chatId.replace(/@.*/, ''),
    unreadCount: 0,
    lastMessage: 'Interested in pricing',
    lastTimestamp: lastInboundAtMs,
    isGroup: false,
    agentMode: 'autopilot',
  });
  store.addMessage({
    id: `msg-${chatId}-1`,
    chatId,
    sender: chatId,
    senderName: name,
    text: 'Interested in pricing',
    timestamp: lastInboundAtMs,
    isFromMe: false,
    type: 'text',
  });
}

describe('Smart Agentic Broadcast System', () => {
  test('filters strictly by previous connection, excludes groups and opt-outs', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    const now = Date.now();

    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Ahmed Ali', now - 3_600_000);
    seedConnectedChat(memoryStore, '201009998877@s.whatsapp.net', 'Sara Hassan', now - 7_200_000);
    // Group chat should be excluded
    memoryStore.saveChat({ id: '120363000@g.us', name: 'VIP Group', isGroup: true, unreadCount: 0, lastTimestamp: now, agentMode: 'autopilot' });
    // Chat with no messages and no timestamp should be excluded
    memoryStore.saveChat({ id: '201000000000@s.whatsapp.net', name: 'Cold Lead', isGroup: false, unreadCount: 0, agentMode: 'autopilot' });

    broadcastStore.markOptOut('201009998877@s.whatsapp.net', 'user_requested', now);

    const eligible = broadcastStore.findEligibleAudience({}, now);
    expect(eligible.map((c) => c.chatId)).toEqual(['201001112233@s.whatsapp.net']);
    memoryStore.close();
  });

  test('supports preview_approve workflow with Baileys rich media and skip/edit', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    const now = Date.now();

    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Ahmed', now - 1000);
    seedConnectedChat(memoryStore, '201004445566@s.whatsapp.net', 'Mona', now - 2000);

    const sentMedia: Array<{ chatId: string; kind: string; caption?: string }> = [];
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer({ brandName: 'Fable' }),
      whatsappClient: {
        getState: () => ({ state: 'connected', updatedAt: Date.now() }),
        sendMessage: async () => ({ messageId: 'wa-text-1' }),
        sendVoiceNote: async () => ({ messageId: 'wa-voice-1' }),
        sendRichMedia: async (chatId, media) => {
          sentMedia.push({ chatId, kind: media.kind, caption: media.kind === 'audio' ? undefined : media.caption });
          return { messageId: `wa-media-${sentMedia.length}` };
        },
      },
      defaultTransport: 'baileys',
      sleep: async () => {},
    });

    const created = await orchestrator.createCampaign({
      name: 'Spring Promo',
      goal: 'New 20% discount for {{name}}',
      approvalMode: 'preview_approve',
      richContent: {
        kind: 'image',
        messageGoal: 'New 20% discount for {{name}}',
        mediaBase64: Buffer.from('fake-png').toString('base64'),
        mimeType: 'image/png',
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });

    expect(created.campaign.status).toBe('draft');
    expect(created.recipients.length).toBe(2);
    expect(sentMedia.length).toBe(0);

    // Edit first recipient and skip second
    const [first, second] = created.recipients;
    if (!first || !second) throw new Error('Expected 2 recipients');
    broadcastStore.updateRecipientDraft(first.id, { personalizedText: 'Custom offer for Ahmed!' });
    broadcastStore.updateRecipientDraft(second.id, { status: 'skipped' });

    orchestrator.approveCampaign(created.campaign.id);
    await orchestrator.startDispatchInBackground(created.campaign.id);

    expect(sentMedia).toEqual([
      { chatId: '201001112233@s.whatsapp.net', kind: 'image', caption: 'Custom offer for Ahmed!' },
    ]);
    const finalCampaign = broadcastStore.getCampaign(created.campaign.id);
    expect(finalCampaign?.status).toBe('completed');
    memoryStore.close();
  });

  test('routes Meta Cloud outside-24h to rich template and within-24h to rich media', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    const now = 1_700_000_000_000;

    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Recent User', now - 60 * 60 * 1000);
    seedConnectedChat(memoryStore, '201007778899@s.whatsapp.net', 'Older User', now - 48 * 60 * 60 * 1000);

    const payloads: Array<{ type: string; to: string }> = [];
    const metaClient = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0',
        phoneNumberId: '123456789',
        accessToken: ['meta', 'token', 'test'].join('-'),
        appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token',
      },
      now: () => now,
      fetch: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON transport payload');
        const body: unknown = JSON.parse(init.body);
        if (!isRecord(body) || typeof body.type !== 'string' || typeof body.to !== 'string') {
          throw new Error('Expected a transport message type and recipient');
        }
        payloads.push({ type: body.type, to: body.to });
        return new Response(JSON.stringify({ messages: [{ id: `wamid.test_${payloads.length}` }] }), { status: 200 });
      },
    });

    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      metaClient,
      defaultTransport: 'meta-cloud',
      now: () => now,
      sleep: async () => {},
    });

    const created = await orchestrator.createCampaign({
      name: 'Meta Hybrid',
      goal: 'Check out our new catalog',
      transport: 'meta-cloud',
      approvalMode: 'autonomous',
      richContent: {
        kind: 'image',
        messageGoal: 'Check out our new catalog',
        mediaUrl: 'https://example.com/catalog.jpg',
        templateName: 'catalog_update',
        templateLanguage: 'en_US',
        templateHeaderMediaType: 'image',
        templateHeaderMediaUrl: 'https://example.com/catalog.jpg',
        templateButtons: [{ type: 'url', text: 'View', urlOrPayload: 'offer-2026' }],
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });

    await orchestrator.startDispatchInBackground(created.campaign.id);

    expect(payloads).toEqual([
      { type: 'image', to: '201001112233' },
      { type: 'template', to: '201007778899' },
    ]);
    memoryStore.close();
  });

  test('schedules follow-up on read receipt, cancels on reply, and handles opt-out', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    let clock = 1_700_000_000_000;

    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'ReadNoReply', clock - 1000);
    seedConnectedChat(memoryStore, '201002223344@s.whatsapp.net', 'RepliedUser', clock - 1000);

    const sentTexts: Array<{ chatId: string; text: string }> = [];
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      whatsappClient: {
        getState: () => ({ state: 'connected', updatedAt: Date.now() }),
        sendMessage: async (chatId, text) => {
          sentTexts.push({ chatId, text });
          return { messageId: `msg-sent-${sentTexts.length}` };
        },
        sendVoiceNote: async () => ({ messageId: 'voice-1' }),
        sendRichMedia: async () => ({ messageId: 'media-1' }),
      },
      defaultTransport: 'baileys',
      now: () => clock,
      sleep: async () => {},
    });

    const created = await orchestrator.createCampaign({
      name: 'FollowUp Test',
      goal: 'Special offer for {{name}}',
      approvalMode: 'autonomous',
      richContent: { kind: 'text', messageGoal: 'Special offer for {{name}}' },
      followUp: { enabled: true, delayMinutes: 30, maxFollowUps: 1, triggerOn: 'read_no_reply', messagePrompt: 'Checking in' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);

    // Both read the message
    orchestrator.onMessageReceipt('msg-sent-1', 'read');
    orchestrator.onMessageReceipt('msg-sent-2', 'read');

    // Second user replies, cancelling their follow-up
    orchestrator.onInboundMessage('201002223344@s.whatsapp.net', 'Yes, send details!');

    // Advance clock 31 minutes and tick follow-ups
    clock += 31 * 60_000;
    const processed = await orchestrator.tickFollowUps();
    expect(processed).toBe(1);
    expect(sentTexts.length).toBe(3);
    expect(sentTexts[2]?.chatId).toBe('201001112233@s.whatsapp.net');

    // Opt-out keyword blocks future broadcasts
    orchestrator.onInboundMessage('201001112233@s.whatsapp.net', 'STOP');
    expect(broadcastStore.isOptedOut('201001112233@s.whatsapp.net')).toBe(true);
    memoryStore.close();
  });

  test('exposes HTTP API routes and agent tools', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Laila', Date.now() - 5000);

    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      whatsappClient: {
        getState: () => ({ state: 'connected', updatedAt: Date.now() }),
        sendMessage: async () => ({ messageId: 'wa-api-1' }),
        sendVoiceNote: async () => ({ messageId: 'wa-api-v1' }),
        sendRichMedia: async () => ({ messageId: 'wa-api-m1' }),
      },
      defaultTransport: 'baileys',
      sleep: async () => {},
    });

    const app = new Hono();
    registerBroadcastRoutes(app, { store: broadcastStore, orchestrator });

    const audienceRes = await app.request('/api/broadcasts/audience');
    expect(audienceRes.status).toBe(200);
    const audienceJson: unknown = await audienceRes.json();
    if (!isRecord(audienceJson) || !Array.isArray(audienceJson.contacts)) throw new Error('Expected an audience list');
    expect(audienceJson.contacts.length).toBe(1);

    const journal = new ActionJournal({ dbPath: ':memory:' });
    const registry = new ToolRegistry(journal);
    registerBroadcastTools(registry, 'brand-1', { store: broadcastStore, orchestrator });
    const toolRes = await registry.run({
      brandId: 'brand-1',
      toolName: 'broadcast_find_audience',
      workflowId: 'wf-1',
      idempotencyKey: 'key-1',
      input: { limit: 10 },
    });
    expect(toolRes.status).toBe('confirmed');
    expect(toolRes.output).toMatchObject({ count: 1 });

    journal.close();
    memoryStore.close();
  });
});

test('excludes outbound-only and timestamp-only chats and treats an empty selection as empty', () => {
  const memory = new MemoryStore({dataDir:':memory:',dbPath:':memory:'});
  try {
    const now=Date.now();
    seedConnectedChat(memory,'111@s.whatsapp.net','Genuine',now);
    memory.saveChat({id:'222@s.whatsapp.net',name:'Imported',isGroup:false,unreadCount:0,lastTimestamp:now,agentMode:'autopilot'});
    memory.saveChat({id:'333@s.whatsapp.net',name:'Outbound',isGroup:false,unreadCount:0,lastTimestamp:now,agentMode:'autopilot'});
    memory.addMessage({id:'outbound-only',chatId:'333@s.whatsapp.net',sender:'me',text:'Hello',timestamp:now,isFromMe:true,type:'text'});
    const store=memory.getBroadcastStore();
    expect(store.findEligibleAudience().map(c=>c.chatId)).toEqual(['111@s.whatsapp.net']);
    expect(store.findEligibleAudience({chatIds:[]})).toEqual([]);
  } finally {memory.close();}
});

test("never offers WhatsApp's own service account as a campaign recipient", () => {
  const memory = new MemoryStore({dataDir:':memory:',dbPath:':memory:'});
  try {
    const now=Date.now();
    seedConnectedChat(memory,'111@s.whatsapp.net','Genuine',now);
    seedConnectedChat(memory,'0@s.whatsapp.net','WhatsApp',now);
    const store=memory.getBroadcastStore();
    expect(store.findEligibleAudience().map(c=>c.chatId)).toEqual(['111@s.whatsapp.net']);
    expect(store.findEligibleAudience({chatIds:['0@s.whatsapp.net']})).toEqual([]);
  } finally {memory.close();}
});

test('personalization uses only the selected contact history and explicit self-introduction', async () => {
  const memory=new MemoryStore({dataDir:':memory:',dbPath:':memory:'});
  try {
    const now=Date.now();
    seedConnectedChat(memory,'111@s.whatsapp.net','111',now-1000);
    seedConnectedChat(memory,'222@s.whatsapp.net','Other',now-2000);
    memory.addMessage({id:'intro',chatId:'111@s.whatsapp.net',sender:'111',text:'My name is Layla. Interested in the blue backpack.',timestamp:now,isFromMe:false,type:'text'});
    memory.addMessage({id:'other-context',chatId:'222@s.whatsapp.net',sender:'222',text:'Interested in the red jacket.',timestamp:now,isFromMe:false,type:'text'});
    let prompt='';
    const composer=new BroadcastComposer({provider:llmProviderFromGeminiStub({generateContent:async contents=>{
      prompt=JSON.stringify(contents);
      return {text:'Hi Layla, the new backpack collection is available.',functionCalls:[]};
    }})});
    const orchestrator=new BroadcastOrchestrator({store:memory.getBroadcastStore(),memoryStore:memory,composer});
    const result=await orchestrator.createCampaign({name:'New collection',goal:'Announce the new collection',audienceFilter:{chatIds:['111@s.whatsapp.net']},richContent:{kind:'text',messageGoal:'Announce the new collection'}});
    expect(prompt).toContain('blue backpack');
    expect(prompt).not.toContain('red jacket');
    expect(result.recipients.map(r=>[r.contactName,r.personalizedText])).toEqual([['Layla','Hi Layla, the new backpack collection is available.']]);
  } finally {memory.close();}
});

test('studio requires permission and individual approval; regenerating resets approval', async () => {
  const memory = new MemoryStore({dataDir:':memory:'});
  const store = memory.getBroadcastStore();
  const now = Date.now();
  seedConnectedChat(memory, '111@s.whatsapp.net', '111', now-172800000);
  memory.addMessage({id:'name',chatId:'111@s.whatsapp.net',sender:'111',text:'اسمي سارة',timestamp:now-172800000,isFromMe:false,type:'text'});
  const sends: string[] = [];
  const composer = new BroadcastComposer({provider:llmProviderFromGeminiStub({generateContent:async()=>({text:'Thank you for your previous inquiry.'})})});
  const orchestrator = new BroadcastOrchestrator({store,memoryStore:memory,composer,whatsappClient:{
    getState:()=>({state:'connected',updatedAt:now}),sendMessage:async(id,text)=>{sends.push(id+':'+text);return {messageId:'studio-msg'};},
    sendRichMedia:async()=>({messageId:'media'}),sendVoiceNote:async()=>({messageId:'voice'}),
  },sleep:async()=>{}});
  const app = new Hono();
  registerBroadcastRoutes(app,{store,orchestrator});
  const body = {name:'Test',goal:'Offer',approvalMode:'preview_approve',audienceFilter:{chatIds:['111@s.whatsapp.net'],skipActiveHours:24},
    richContent:{kind:'text',messageGoal:'Offer',compositionMode:'conversation',brief:{cta:'Reply',tone:'adaptive',constraints:'No invented claims',useBrandKnowledge:false}},
    pacing:{minDelayMs:0,maxDelayMs:0,maxWindowMinutes:60}};
  const request=(path:string,payload:unknown)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  try {
    expect((await request('/api/broadcasts',body)).status).toBe(422);
    expect(store.listCampaigns()).toHaveLength(0);
    expect((await request('/api/broadcasts',{...body,permissionConfirmed:true})).status).toBe(201);
    const campaign=store.listCampaigns()[0];
    if(!campaign)throw new Error('No campaign');
    const recipient=store.listRecipients(campaign.id)[0];
    if(!recipient)throw new Error('No recipient');
    expect(recipient.contactName).toBe('سارة');
    expect(orchestrator.approveCampaign(campaign.id)).toBeNull();
    expect(sends).toHaveLength(0);
    expect(store.updateRecipientDraft(recipient.id,{status:'approved'})?.status).toBe('approved');
    const regenerated=await orchestrator.regenerateDraft(campaign.id,recipient.id,'Sara');
    expect(regenerated).toMatchObject({status:'draft',contactName:'Sara',richContent:{personalization:{nameSource:'operator'}}});
    expect(orchestrator.approveCampaign(campaign.id)).toBeNull();
    expect(store.updateRecipientDraft(recipient.id,{status:'approved',personalizedText:'Hello Sara, here is the approved offer.'})?.status).toBe('approved');
    expect(orchestrator.approveCampaign(campaign.id)?.status).toBe('approved');
    await orchestrator.startDispatchInBackground(campaign.id);
    expect(sends).toEqual(['111@s.whatsapp.net:Hello Sara, here is the approved offer.']);
    expect(store.getRecipient(recipient.id)?.status).toBe('sent');
    await orchestrator.startDispatchInBackground(campaign.id);
    expect(sends).toHaveLength(1);
    expect(store.updateRecipientDraft(recipient.id,{personalizedText:'changed'})).toBeNull();
  } finally { memory.close(); }
});

test('studio eligibility rechecks active chats and excludes later opt-outs before dispatch', async()=>{
  const memory=new MemoryStore({dataDir:':memory:'});
  const store=memory.getBroadcastStore();
  const now=Date.now();
  seedConnectedChat(memory,'111@s.whatsapp.net','Ahmed',now-172800000);
  seedConnectedChat(memory,'222@s.whatsapp.net','Sara',now-172800000);
  seedConnectedChat(memory,'333@s.whatsapp.net','Recent',now-1000);
  const sent:string[]=[];
  const orchestrator=new BroadcastOrchestrator({store,memoryStore:memory,composer:new BroadcastComposer({provider:llmProviderFromGeminiStub({generateContent:async()=>({text:'Approved offer'})})}),
    whatsappClient:{getState:()=>({state:'connected',updatedAt:now}),sendMessage:async(id)=>{sent.push(id);return {messageId:'sent'};},sendVoiceNote:async()=>({messageId:'voice'}),sendRichMedia:async()=>({messageId:'media'})},sleep:async()=>{}});
  try {
    expect(store.findEligibleAudience({skipActiveHours:24}).map(c=>c.chatId).toSorted()).toEqual(['111@s.whatsapp.net','222@s.whatsapp.net']);
    const {campaign,recipients}=await orchestrator.createCampaign({name:'Warm',goal:'Offer',permissionConfirmed:true,audienceFilter:{chatIds:['111@s.whatsapp.net','222@s.whatsapp.net'],skipActiveHours:24},richContent:{kind:'text',messageGoal:'Offer',compositionMode:'conversation'}});
    for(const r of recipients)store.updateRecipientDraft(r.id,{status:'approved'});
    memory.addMessage({id:'new-inbound',chatId:'111@s.whatsapp.net',sender:'111',text:'A new question',timestamp:now,isFromMe:false,type:'text'});
    store.markOptOut('222@s.whatsapp.net','stop',now);
    orchestrator.approveCampaign(campaign.id);
    await orchestrator.startDispatchInBackground(campaign.id);
    expect(sent).toEqual([]);
    expect(store.listRecipients(campaign.id).map(r=>r.status).toSorted()).toEqual(['opted_out','skipped']);
  }finally{memory.close();}
});

test('studio fails closed when model unavailable and does not persist a partial campaign',async()=>{
  const memory=new MemoryStore({dataDir:':memory:'});
  const store=memory.getBroadcastStore();
  seedConnectedChat(memory,'111@s.whatsapp.net','111',Date.now());
  try{
    const orchestrator=new BroadcastOrchestrator({store,memoryStore:memory,composer:new BroadcastComposer()});
    let error: unknown;
    try { await orchestrator.createCampaign({name:'Offer',goal:'Offer',permissionConfirmed:true,audienceFilter:{chatIds:['111@s.whatsapp.net']},richContent:{kind:'text',messageGoal:'Offer',compositionMode:'conversation'}}); } catch (err) { error=err; }
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : '').toContain('configured model');
    expect(store.listCampaigns()).toHaveLength(0);
    const contact=store.findEligibleAudience()[0];
    if(!contact)throw new Error('No contact');
    expect(await new BroadcastComposer().personalizeForContact(contact,'Hello {{name}}, here is the offer.',{templateOnly:true})).not.toContain('{{');
  }finally{memory.close();}
});


const followUpFallbackContact = (name: string) => ({
  chatId: '201001112233@s.whatsapp.net',
  name,
  stage: 'lead',
  facts: [] as string[],
  memories: [] as string[],
  messageCount: 3,
});
const followUpInstruction = 'Check in politely about the catalog\nOriginal message: Here is our summer catalog with prices.';

describe('Issue #137: follow-up fallback never sends composition instructions', () => {
  const contact = followUpFallbackContact;
  const instruction = followUpInstruction;

  test('unknown-name, known-name, name-in-original, arabic, and provider-failure fallbacks are all customer-facing', async () => {
    const composer = new BroadcastComposer();

    const unknown = await composer.personalizeForContact(contact('Unknown'), instruction, { isFollowUp: true });
    expect(unknown).not.toContain('Original message');
    expect(unknown).not.toContain('Check in politely');
    expect(unknown.length).toBeGreaterThan(0);

    const known = await composer.personalizeForContact(contact('Ahmed'), instruction, { isFollowUp: true });
    expect(known).toContain('Ahmed');
    expect(known).not.toContain('Original message');

    const nameInOriginal = await composer.personalizeForContact(
      contact('Ahmed'),
      'Follow up\nOriginal message: Hi Ahmed, here is the catalog.',
      { isFollowUp: true },
    );
    expect(nameInOriginal).toContain('Ahmed');
    expect(nameInOriginal).not.toContain('Original message');

    const arabic = await composer.personalizeForContact(
      contact('Unknown'),
      'تابع مع العميل بلطف\nOriginal message: عرض الصيف متاح الآن',
      { isFollowUp: true },
    );
    expect(arabic).not.toContain('Original message');
    expect(/[\u0600-\u06FF]/.test(arabic)).toBe(true);

    // Provider failure takes the same fallback path as an absent model.
    const failing = new BroadcastComposer({
      provider: llmProviderFromGeminiStub({ generateContent: async () => { throw new Error('provider down'); } }),
    });
    const onOutage = await failing.personalizeForContact(contact('Ahmed'), instruction, { isFollowUp: true });
    expect(onOutage).toBe(known);
    expect(onOutage).not.toContain('Original message');

    // Transport-backed follow-up dispatch with no model still sends customer-facing text.
    const memory = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const now = Date.now();
    try {
      seedConnectedChat(memory, '201009998877@s.whatsapp.net', 'Ahmed', now - 86_400_000);
      const sentFollowUps: string[] = [];
      const store = memory.getBroadcastStore();
      const orchestrator = new BroadcastOrchestrator({
        store,
        composer: new BroadcastComposer({}),
        memoryStore: memory,
        defaultTransport: 'baileys',
        whatsappClient: {
          getState: () => ({ state: 'connected', updatedAt: now }),
          sendMessage: async (_chatId: string, text: string) => {
            sentFollowUps.push(text);
            return { messageId: `msg-${sentFollowUps.length}` };
          },
          sendVoiceNote: async () => ({ messageId: 'voice-1' }),
          sendRichMedia: async () => ({ messageId: 'media-1' }),
        },
        now: () => now,
        sleep: async () => {},
      });
      const { campaign, recipients } = await orchestrator.createCampaign({
        name: 'Follow-up fallback transport test',
        goal: 'Offer',
        transport: 'baileys',
        approvalMode: 'preview_approve',
        audienceFilter: { chatIds: ['201009998877@s.whatsapp.net'] },
        richContent: { kind: 'text', messageGoal: 'Hi Ahmed, here is our offer.' },
        followUp: { enabled: true, delayMinutes: 5, maxFollowUps: 1, triggerOn: 'read_no_reply', messagePrompt: 'Check in politely' },
        pacing: { minDelayMs: 0, maxDelayMs: 0 },
      });
      const recipient = recipients[0];
      if (!recipient) throw new Error('expected recipient');
      store.updateCampaignStatus(campaign.id, 'running');
      store.updateRecipientDelivery(recipient.id, { status: 'read', readAt: now - 10 * 60_000, nextFollowUpAt: now - 1000 });
      await orchestrator.tickFollowUps();
      expect(sentFollowUps.length).toBe(1);
      expect(sentFollowUps[0]).toContain('Ahmed');
      expect(sentFollowUps[0]).not.toContain('Check in politely');
      expect(sentFollowUps[0]).not.toContain('Original message');
      expect(store.getCampaign(campaign.id)?.status).toBe('running');
    } finally {
      memory.close();
    }

    // Non-follow-up deterministic behavior is unchanged.
    const firstTouch = await composer.personalizeForContact(contact('Ahmed'), 'Here is our summer catalog.', {});
    expect(firstTouch).toContain('summer catalog');
  });
});

describe('Issue #134: audience filters apply before candidate truncation', () => {
  test('an older sole stage match beyond the newest 500 chats is still returned', () => {
    const memory = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const store = memory.getBroadcastStore();
    const now = Date.now();
    try {
      for (let i = 0; i < 501; i++) {
        seedConnectedChat(memory, `2010000${String(i).padStart(5, '0')}@s.whatsapp.net`, `Lead ${i}`, now - i * 1000);
      }
      // The oldest chat is the only customer-stage match, and genuinely dormant.
      seedConnectedChat(memory, '201009999999@s.whatsapp.net', 'Dormant Customer', now - 3 * 86_400_000);
      memory.updateDossierExtracts('201009999999@s.whatsapp.net', { stage: 'customer' });

      const matches = store.findEligibleAudience({ stages: ['customer'] }, now);
      expect(matches.map((m) => m.chatId)).toEqual(['201009999999@s.whatsapp.net']);

      // A text query that only matches the oldest chat's history still finds it
      // across keyset batches, while guards and caps stay effective.
      const queried = store.findEligibleAudience({ query: 'dormant' }, now);
      expect(queried.map((m) => m.chatId)).toEqual(['201009999999@s.whatsapp.net']);

      const capped = store.findEligibleAudience({ limit: 3 }, now);
      expect(capped).toHaveLength(3);

      const dormantWindow = store.findEligibleAudience({ inactiveAtLeastDays: 1 }, now);
      expect(dormantWindow.map((m) => m.chatId)).toEqual(['201009999999@s.whatsapp.net']);
    } finally {
      memory.close();
    }
  });
});

describe('Issue #135: integer listing limits at the store boundary', () => {
  test('listCampaigns normalizes fractional and non-finite limits instead of hitting SQLite with them', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    store.createCampaign(validCampaignInput());
    expect(store.listCampaigns(1.5)).toHaveLength(1);
    expect(store.listCampaigns(Number.NaN)).toHaveLength(1);
    expect(store.listCampaigns(Number.POSITIVE_INFINITY)).toHaveLength(1);
    expect(store.listCampaigns(0.2)).toHaveLength(1);
    expect(store.listCampaigns(1)).toHaveLength(1);
    db.close();
  });
});

describe('Issue #131: monotonic recipient delivery state', () => {
  test('a confirmed delivery cannot be downgraded to failed; the error is still recorded', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    const { recipients } = store.createCampaignWithRecipients(validCampaignInput(), [{
      chatId: '201001112233@s.whatsapp.net',
      contactName: 'Ahmed',
      personalizedText: 'Hello Ahmed',
      richContent: { kind: 'text', messageGoal: 'x' },
      status: 'approved',
    }]);
    const recipient = recipients[0];
    if (!recipient) throw new Error('expected a recipient');
    const sentAt = Date.now();
    const sent = store.updateRecipientDelivery(recipient.id, {
      status: 'sent',
      providerMessageId: 'native-1',
      sentAt,
      error: null,
    });
    expect(sent?.status).toBe('sent');

    const fenced = store.updateRecipientDelivery(recipient.id, {
      status: 'failed',
      error: 'local bookkeeping exploded',
    });
    expect(fenced?.status).toBe('sent');
    expect(fenced?.providerMessageId).toBe('native-1');
    expect(fenced?.sentAt).toBe(sentAt);
    expect(fenced?.error).toBe('local bookkeeping exploded');

    // A genuine transport failure before any confirmation still marks failed.
    const { recipients: second } = store.createCampaignWithRecipients(validCampaignInput(), [{
      chatId: '201004445566@s.whatsapp.net',
      contactName: 'Sara',
      personalizedText: 'Hello Sara',
      richContent: { kind: 'text', messageGoal: 'x' },
      status: 'approved',
    }]);
    const unsent = second[0];
    if (!unsent) throw new Error('expected a second recipient');
    expect(store.updateRecipientDelivery(unsent.id, { status: 'failed', error: 'transport down' })?.status).toBe('failed');
    db.close();
  });
});

const validCampaignInput = () => ({
  name: 'Launch Week',
  goal: 'Invite customers to the launch',
  transport: 'baileys' as const,
  approvalMode: 'preview_approve' as const,
  status: 'draft' as const,
  audienceFilter: {},
  richContent: { kind: 'text' as const, messageGoal: 'Invite customers to the launch' },
  followUp: { enabled: false, delayMinutes: 120, maxFollowUps: 1, triggerOn: 'read_no_reply' as const, messagePrompt: 'Check in politely' },
  pacing: { minDelayMs: 2500, maxDelayMs: 6500 },
  createdBy: 'owner' as const,
});

const countRows = (db: Database, table: string): number => {
  const row: unknown = db.query(`SELECT COUNT(*) AS c FROM ${table}`).get();
  if (!isRecord(row) || typeof row.c !== 'number') throw new Error('count query returned no numeric row');
  return row.c;
};

describe('Issue #132: campaign config validation and atomic creation', () => {
  test('an invalid persisted record is rejected before any row is written', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    const bad = validCampaignInput();
    (bad.followUp as { triggerOn: string }).triggerOn = 'whenever_they_feel';
    expect(() => store.createCampaign(bad)).toThrow(/follow-up/i);
    expect(countRows(db, 'broadcast_campaigns')).toBe(0);
    expect(store.listCampaigns()).toHaveLength(0);
    db.close();
  });

  test('campaign plus recipients commit atomically: a recipient-write failure leaves zero rows', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    const recipients = [{
      chatId: '201001112233@s.whatsapp.net',
      contactName: 'Ahmed',
      personalizedText: 'Hello Ahmed',
      richContent: { kind: 'text' as const, messageGoal: 'x' },
      status: 'draft' as const,
    }];
    const first = recipients[0];
    if (!first) throw new Error('expected a recipient fixture');
    Object.defineProperty(first.richContent, 'unserializable', {
      enumerable: true,
      get(): never {
        throw new Error('recipient payload broke mid-transaction');
      },
    });
    expect(() => store.createCampaignWithRecipients(
      validCampaignInput(),
      recipients,
    )).toThrow();
    expect(countRows(db, 'broadcast_campaigns')).toBe(0);
    expect(countRows(db, 'broadcast_recipients')).toBe(0);
    db.close();
  });

  test('atomic creation persists parent and recipients together for valid input', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    const { campaign, recipients } = store.createCampaignWithRecipients(validCampaignInput(), [{
      chatId: '201001112233@s.whatsapp.net',
      contactName: 'Ahmed',
      personalizedText: 'Hello Ahmed',
      richContent: { kind: 'text' as const, messageGoal: 'Hello' },
      status: 'draft' as const,
    }]);
    expect(countRows(db, 'broadcast_campaigns')).toBe(1);
    expect(countRows(db, 'broadcast_recipients')).toBe(1);
    expect(recipients[0]?.campaignId).toBe(campaign.id);
    expect(store.listCampaigns().map(c => c.id)).toEqual([campaign.id]);
    db.close();
  });

  test('a pre-existing malformed row is reported explicitly and never breaks listing', () => {
    const db = new Database(':memory:');
    const store = new BroadcastStore(db);
    const good = store.createCampaign(validCampaignInput());
    db.query(`INSERT INTO broadcast_campaigns (
      id, name, goal, transport, approval_mode, status,
      audience_filter_json, rich_content_json, follow_up_json, pacing_json,
      created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'legacy-bad-row', 'Legacy', 'goal', 'baileys', 'preview_approve', 'draft',
      '{}', '{"kind":"text","messageGoal":"x"}',
      '{"enabled":true,"delayMinutes":30,"maxFollowUps":1,"triggerOn":"bogus","messagePrompt":"hi"}',
      '{"minDelayMs":100,"maxDelayMs":200}', 'owner', 1, 1,
    );
    const listed = store.listCampaigns();
    expect(listed.map(c => c.id)).toEqual([good.id]);
    const malformed = store.findMalformedCampaigns();
    expect(malformed.map(m => m.id)).toEqual(['legacy-bad-row']);
    expect(() => store.getCampaign('legacy-bad-row')).toThrow(/follow-up/i);
    db.close();
  });

  test('orchestrator createCampaign with an unsupported follow-up trigger persists nothing', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Ahmed', Date.now() - 1000);
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer({ brandName: 'Fable' }),
      whatsappClient: {
        getState: () => ({ state: 'connected', updatedAt: Date.now() }),
        sendMessage: async () => ({ messageId: 'wa-1' }),
        sendVoiceNote: async () => ({ messageId: 'wa-2' }),
        sendRichMedia: async () => ({ messageId: 'wa-3' }),
      },
      defaultTransport: 'baileys',
      sleep: async () => {},
    });
    const badInput = {
      name: 'Bad Trigger',
      goal: 'goal',
      richContent: { kind: 'text' as const, messageGoal: 'hello' },
      followUp: { enabled: true, triggerOn: 'read_no_reply' as const },
    };
    (badInput.followUp as { triggerOn: string }).triggerOn = 'whenever_they_feel';
    let orchestratorError: unknown;
    try {
      await orchestrator.createCampaign(badInput);
    } catch (err) {
      orchestratorError = err;
    }
    expect(orchestratorError).toBeInstanceOf(Error);
    expect(orchestratorError instanceof Error ? orchestratorError.message : '').toMatch(/follow-up/i);
    expect(broadcastStore.listCampaigns()).toHaveLength(0);
    memoryStore.close();
  });

  test('POST /api/broadcasts rejects invalid follow-up/pacing fields at the boundary with 400', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Ahmed', Date.now() - 1000);
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer({ brandName: 'Fable' }),
      defaultTransport: 'baileys',
      sleep: async () => {},
    });
    const app = new Hono();
    registerBroadcastRoutes(app, { store: broadcastStore, orchestrator });
    const post = (payload: unknown) => app.request('/api/broadcasts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const base = { name: 'x', goal: 'g', richContent: { kind: 'text', messageGoal: 'hi' } };
    expect((await post({ ...base, followUp: { triggerOn: 'whenever_they_feel' } })).status).toBe(400);
    expect((await post({ ...base, followUp: { delayMinutes: 'soon' } })).status).toBe(400);
    expect((await post({ ...base, pacing: { quietHours: { from: 25, to: 7, timeZone: 'Africa/Cairo' } } })).status).toBe(400);
    expect(broadcastStore.listCampaigns()).toHaveLength(0);
    memoryStore.close();
  });
});


const metaErrorBody = (code: number) => JSON.stringify({
  error: { message: 'raw provider text SECRETTOKENVALUE', code, fbtrace_id: 'TraceB1' }
});

async function runMetaCampaign(fetchImpl: (url: string) => Response | Promise<Response>) {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    const now = 1_700_000_000_000;
    seedConnectedChat(memoryStore, '201001112233@s.whatsapp.net', 'Recent User', now - 60 * 60 * 1000);
    const metaClient = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0', phoneNumberId: '123456789',
        accessToken: ['meta', 'token', 'test'].join('-'), appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token'
      },
      now: () => now,
      fetch: Object.assign(async (url: RequestInfo | URL) => fetchImpl(url instanceof Request ? url.url : url.toString()), { preconnect: () => {} })
    });
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore, memoryStore, composer: new BroadcastComposer(),
      metaClient, defaultTransport: 'meta-cloud', now: () => now, sleep: async () => {}
    });
    const created = await orchestrator.createCampaign({
      name: 'Meta failure handling', goal: 'Catalog update', transport: 'meta-cloud',
      approvalMode: 'autonomous',
      richContent: { kind: 'text', messageGoal: 'Catalog update' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 }
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);
    const recipient = broadcastStore.listRecipients(created.campaign.id)[0];
    const campaign = broadcastStore.getCampaign(created.campaign.id);
    memoryStore.close();
    return { recipient, campaign };
}

describe('broadcast Meta failure handling (#413 max pass)', () => {
  test('permanent Meta rejection fails the recipient with the classified summary', async () => {
    const { recipient } = await runMetaCampaign(() => new Response(metaErrorBody(190), { status: 400 }));
    expect(recipient?.status).toBe('failed');
    expect(recipient?.error).toContain('access token');
    expect(recipient?.error).not.toContain('SECRETTOKENVALUE');
  });

  test('retryable Meta rejection re-queues the recipient and pauses the campaign instead of hammering Meta', async () => {
    const { recipient, campaign } = await runMetaCampaign(() => new Response(metaErrorBody(130429), { status: 400 }));
    expect(recipient?.status).toBe('approved');
    expect(recipient?.error).toContain('rate-limiting');
    expect(campaign?.status).toBe('paused');
  });

  test('ambiguous Meta outcome never marks the recipient failed (duplicate-send safety)', async () => {
    const { recipient, campaign } = await runMetaCampaign(() => { throw new Error('socket reset'); });
    expect(recipient?.status).toBe('queued');
    expect(recipient?.error).toContain('could not be confirmed');
    expect(campaign?.status).toBe('paused');
  });
});

describe('Issue #417 slice 1: ordered Meta template variables', () => {
  const NOW = 1_700_000_000_000;
  const AHMED = '201001112233@s.whatsapp.net';
  const SARA = '201007778899@s.whatsapp.net';

  function metaHarness() {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, AHMED, 'Ahmed Ali', NOW - 48 * 60 * 60 * 1000);
    seedConnectedChat(memoryStore, SARA, 'Sara Hassan', NOW - 48 * 60 * 60 * 1000);
    const bodies: Array<Record<string, unknown>> = [];
    const metaClient = new MetaCloudApi({
      config: {
        graphVersion: 'v21.0',
        phoneNumberId: '123456789',
        accessToken: ['meta', 'token', 'test'].join('-'),
        appSecret: ['app', 'secret', 'test'].join('-'),
        webhookVerifyToken: 'verify-token',
      },
      now: () => NOW,
      fetch: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON transport payload');
        const body: unknown = JSON.parse(init.body);
        if (!isRecord(body)) throw new Error('Expected a transport payload object');
        bodies.push(body);
        return new Response(JSON.stringify({ messages: [{ id: `wamid.test_${bodies.length}` }] }), { status: 200 });
      },
    });
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      metaClient,
      defaultTransport: 'meta-cloud',
      now: () => NOW,
      sleep: async () => {},
    });
    return { memoryStore, broadcastStore, bodies, orchestrator };
  }

  const templateRichContent = {
    kind: 'template' as const,
    messageGoal: 'Order update',
    templateName: 'order_update',
    templateLanguage: 'en_US',
    templateBody: 'Hi {{1}}, order {{2}} total {{3}} EGP',
    templateVariables: [
      { source: 'contact' as const, field: 'first_name' as const },
      { source: 'explicit' as const, name: 'order_id' },
      { source: 'explicit' as const, name: 'amount' },
    ],
  };

  test('binds ordered {{n}} variables from contact fields and per-recipient explicit values', async () => {
    const { memoryStore, broadcastStore, bodies, orchestrator } = metaHarness();
    const created = await orchestrator.createCampaign({
      name: 'Order updates',
      goal: 'Order update',
      transport: 'meta-cloud',
      approvalMode: 'autonomous',
      richContent: templateRichContent,
      templateVariableValuesByChatId: {
        [AHMED]: { order_id: 'A-100', amount: '250' },
        [SARA]: { order_id: 'S-200', amount: '480' },
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);

    expect(bodies).toHaveLength(2);
    expect(templateBodyParams(bodies, '201001112233')).toEqual(['Ahmed', 'A-100', '250']);
    expect(templateBodyParams(bodies, '201007778899')).toEqual(['Sara', 'S-200', '480']);
    expect(broadcastStore.listRecipients(created.campaign.id).map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(broadcastStore.getCampaign(created.campaign.id)?.status).toBe('completed');
    memoryStore.close();
  });

  test('preflight fails only the recipient with a named missing variable and sends nothing to them', async () => {
    const { memoryStore, broadcastStore, bodies, orchestrator } = metaHarness();
    const created = await orchestrator.createCampaign({
      name: 'Order updates',
      goal: 'Order update',
      transport: 'meta-cloud',
      approvalMode: 'autonomous',
      richContent: templateRichContent,
      templateVariableValuesByChatId: {
        [AHMED]: { order_id: 'A-100', amount: '250' },
        [SARA]: { order_id: 'S-200' },
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);

    expect(bodies.map((body) => body.to)).toEqual(['201001112233']);
    const recipients = broadcastStore.listRecipients(created.campaign.id);
    const sara = recipients.find((r) => r.chatId === SARA);
    expect(sara?.status).toBe('failed');
    expect(sara?.error).toContain('{{3}}');
    expect(sara?.error).toContain('amount');
    expect(recipients.find((r) => r.chatId === AHMED)?.status).toBe('sent');
    expect(broadcastStore.getCampaign(created.campaign.id)?.status).toBe('completed');
    memoryStore.close();
  });

  test('rejects a campaign whose bindings do not match the known template body variable count', async () => {
    const { memoryStore, broadcastStore, orchestrator } = metaHarness();
    let createError: unknown;
    try {
      await orchestrator.createCampaign({
        name: 'Broken template',
        goal: 'Order update',
        transport: 'meta-cloud',
        richContent: {
          ...templateRichContent,
          templateVariables: templateRichContent.templateVariables.slice(0, 2),
        },
        pacing: { minDelayMs: 0, maxDelayMs: 0 },
      });
    } catch (err) {
      createError = err;
    }
    expect(createError).toBeInstanceOf(Error);
    expect(createError instanceof Error ? createError.message : '').toMatch(/\{\{3\}\}/);
    expect(broadcastStore.listCampaigns()).toHaveLength(0);
    memoryStore.close();
  });

  test('keeps the legacy single body parameter when no template variables are configured', async () => {
    const { memoryStore, broadcastStore, bodies, orchestrator } = metaHarness();
    const created = await orchestrator.createCampaign({
      name: 'Legacy template',
      goal: 'Hello there',
      transport: 'meta-cloud',
      approvalMode: 'autonomous',
      richContent: {
        kind: 'template',
        messageGoal: 'Hello there',
        templateName: 'catalog_update',
        templateLanguage: 'en_US',
      },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
    });
    await orchestrator.startDispatchInBackground(created.campaign.id);

    const ahmed = broadcastStore.listRecipients(created.campaign.id).find((r) => r.chatId === AHMED);
    if (!ahmed) throw new Error('Expected the Ahmed recipient');
    expect(templateBodyParams(bodies, '201001112233')).toEqual([ahmed.personalizedText]);
    memoryStore.close();
  });

  test('POST /api/broadcasts validates template variable fields at the boundary with 400', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, AHMED, 'Ahmed Ali', NOW - 1000);
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      defaultTransport: 'baileys',
      now: () => NOW,
      sleep: async () => {},
    });
    const app = new Hono();
    registerBroadcastRoutes(app, { store: broadcastStore, orchestrator });
    const post = (payload: unknown) => app.request('/api/broadcasts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const base = { name: 'x', goal: 'g', richContent: templateRichContent };
    expect((await post({ ...base, templateVariableValuesByChatId: { [AHMED]: { amount: 5 } } })).status).toBe(400);
    expect((await post({
      ...base,
      richContent: { ...templateRichContent, templateVariables: [{ source: 'contact', field: 'shoe_size' }] },
    })).status).toBe(400);
    expect(broadcastStore.listCampaigns()).toHaveLength(0);
    expect((await post({ ...base, templateVariableValuesByChatId: { [AHMED]: { order_id: 'A-1', amount: '9' } } })).status).toBe(201);
    memoryStore.close();
  });

  test('rejects credential/OTP template values and mismatched bindings before persistence', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, AHMED, 'Ahmed Ali', NOW - 1000);
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      defaultTransport: 'baileys',
      now: () => NOW,
      sleep: async () => {},
    });
    const fakeKey = ['sk', 'live', '1234567890abcdef1234567890'].join('-');
    await expectRejects(orchestrator.createCampaign({
      name: 'Secret test',
      goal: 'Send',
      richContent: { ...templateRichContent, templateVariableValues: { order_id: fakeKey } },
    }), /sensitive credential or OTP/i);
    await expectRejects(orchestrator.createCampaign({
      name: 'OTP test',
      goal: 'Send',
      richContent: {
        kind: 'template',
        messageGoal: 'OTP',
        templateName: 'verify',
        templateLanguage: 'en_US',
        templateBody: 'Code {{1}}',
        templateVariables: [{ source: 'explicit', name: 'otp' }],
      },
      templateVariableValuesByChatId: { [AHMED]: { otp: '482910' } },
    }), /sensitive credential or OTP/i);
    expect(() => broadcastStore.createCampaignWithRecipients({
      name: 'Direct mismatch',
      goal: 'Send',
      transport: 'meta-cloud',
      approvalMode: 'preview_approve',
      status: 'draft',
      audienceFilter: {},
      richContent: {
        kind: 'template',
        messageGoal: 'Order',
        templateName: 'order_confirmed',
        templateLanguage: 'en_US',
        templateBody: 'Hi {{1}}, order {{2}}',
        templateVariables: [{ source: 'contact', field: 'first_name' }],
      },
      followUp: { enabled: false, delayMinutes: 120, maxFollowUps: 1, triggerOn: 'read_no_reply', messagePrompt: 'hi' },
      pacing: { minDelayMs: 0, maxDelayMs: 0 },
      createdBy: 'owner',
    }, [])).toThrow(/count mismatch/i);
    expect(broadcastStore.listCampaigns()).toHaveLength(0);
    memoryStore.close();
  });

  test('broadcast_create_campaign agent tool accepts template bindings and per-recipient values', async () => {
    const memoryStore = new MemoryStore({ dataDir: ':memory:', dbPath: ':memory:' });
    const broadcastStore = memoryStore.getBroadcastStore();
    seedConnectedChat(memoryStore, AHMED, 'Ahmed Ali', NOW - 1000);
    const orchestrator = new BroadcastOrchestrator({
      store: broadcastStore,
      memoryStore,
      composer: new BroadcastComposer(),
      defaultTransport: 'baileys',
      now: () => NOW,
      sleep: async () => {},
    });
    const journal = new ActionJournal({ dbPath: ':memory:' });
    const registry = new ToolRegistry(journal);
    registerBroadcastTools(registry, 'brand-1', { store: broadcastStore, orchestrator });
    const workflowId = journal.createWorkflow({ brandId: 'brand-1', contactId: AHMED, goal: 'Create template broadcast' });
    const result = await registry.run({
      brandId: 'brand-1',
      toolName: 'broadcast_create_campaign',
      workflowId,
      idempotencyKey: 'tpl-tool-1',
      input: {
        name: 'Agent Template',
        goal: 'Notify order',
        kind: 'template',
        templateName: 'order_confirmed',
        templateBody: 'Hi {{1}}, order {{2}} total {{3}}',
        templateVariables: [
          { source: 'contact', field: 'first_name' },
          { source: 'explicit', name: 'order_id' },
          { source: 'explicit', name: 'amount' },
        ],
        templateVariableValues: { amount: '150 EGP' },
        templateVariableValuesByChatId: { [AHMED]: { order_id: 'ORD-77' } },
      },
    });
    expect(result.status).toBe('confirmed');
    const campaigns = broadcastStore.listCampaigns();
    expect(campaigns).toHaveLength(1);
    const campaign = campaigns[0];
    if (!campaign) throw new Error('Expected created campaign');
    const recipients = broadcastStore.listRecipients(campaign.id);
    expect(recipients[0]?.richContent.templateVariableValues).toEqual({ amount: '150 EGP', order_id: 'ORD-77' });
    memoryStore.close();
  });
});
