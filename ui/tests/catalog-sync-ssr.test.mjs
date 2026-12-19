import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
const root=fileURLToPath(new URL('..',import.meta.url));
const vite=await createServer({root,configFile:false,server:{middlewareMode:true},appType:'custom'});
after(async()=>{await vite.close()});
const {LocaleProvider}=await vite.ssrLoadModule('/src/i18n.tsx');
const {BrandWorkspace}=await vite.ssrLoadModule('/src/components/BrandBrainPage.tsx');
const {CatalogSyncPanel}=await vite.ssrLoadModule('/src/components/CatalogSyncPanel.tsx');
const {salesAgentApi}=await vite.ssrLoadModule('/src/api/client.ts');
const helpers=await vite.ssrLoadModule('/src/components/catalog-sync-helpers.ts');
const scope={brandId:'brand-a',token:['fixture','owner'].join('-')};

await test('Catalog sync tab is reachable from the customization workspace',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(BrandWorkspace,{scope,initial:{sources:[],tools:[],conflicts:[]}})));
 assert.match(html,/Catalog &amp; store sync/);
});

await test('Catalog panel renders an honest loading state before data arrives',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(CatalogSyncPanel,{scope})));
 assert.match(html,/Loading catalog sync/);
});

await test('sync badge, photo flags and swing confirmation stay honest',()=>{
 const source={id:'src-1',brandId:'brand-a',name:'Feed',format:'json',mapping:{price:'amount'},currency:'EGP',priceSwingThresholdPct:30,syncIntervalMinutes:360,enabled:true};
 const healthy={sources:[{source,lastRun:{id:'r1',sourceId:'src-1',startedAt:1,finishedAt:2,status:'applied',dryRun:false,summary:{added:1,changed:0,retired:0,unchanged:0,rejected:0,swingsHeld:0},heldSwings:[]},activeItems:1,retiredItems:0,staleItems:0}],totalStaleItems:0,totalRetiredItems:0};
 assert.equal(helpers.deriveSyncBadge(healthy,0,null).state,'healthy');
 assert.equal(helpers.deriveSyncBadge({sources:[],totalStaleItems:0,totalRetiredItems:0},0,null).state,'no_sources');
 assert.equal(helpers.deriveSyncBadge(healthy,3,null).state,'degraded');
 assert.deepEqual(helpers.photoIssues([{sku:'a',imageUrls:[]},{sku:'b',imageUrls:['https://x.example/b.jpg']}],new Set(['b'])),[{sku:'a',kind:'no_photos'},{sku:'b',kind:'cover_broken'}]);
 assert.deepEqual(helpers.validatePhotoUrls(['http://x.example/1.jpg']),{ok:false,error:'not_https'});
 const confirmationId='a'.repeat(64);
 const plan={sourceId:'src-1',generatedAt:1,totalRows:1,changes:[{sku:'s1',externalId:'s1',kind:'changed',swingHeld:true,confirmationId}],rejections:[],warnings:[],summary:{added:0,changed:1,retired:0,unchanged:0,rejected:0,swingsHeld:1}};
 assert.deepEqual(helpers.confirmedSwingIds(plan,new Set()),[]);
 assert.deepEqual(helpers.confirmedSwingIds(plan,new Set([confirmationId])),[confirmationId]);
 assert.equal(helpers.providerNeedsApiCredentials('nuvemshop'),true);
 assert.equal(helpers.providerNeedsApiCredentials('generic'),false);
});

await test('catalog client reads hit the owner-gated routes with the token in a header',async()=>{
 const original=globalThis.fetch;
 const seen=[];
 try{
  globalThis.fetch=async (url,init)=>{
   seen.push({url,method:init?.method??'GET',token:new Headers(init.headers).get('x-agent-owner-token')});
   if(url.endsWith('/sales/catalog/sync-runs?sourceId=src-1')) return Response.json({runs:[{id:'run-1',sourceId:'src-1',startedAt:1,status:'applied',dryRun:false,summary:{added:1,changed:0,retired:0,unchanged:0,rejected:1,swingsHeld:0},heldSwings:[],rejections:[{rowIndex:0,reason:'currency mismatch'}]}]});
   if(url.endsWith('/sales/store/events')) return Response.json({events:[{id:'evt-1',provider:'nuvemshop',eventId:'nuvemshop:order/created:9',eventType:'order/created',status:'ignored',error:'id-only delivery: fetching the order requires store API credentials',receivedAt:5}],summary:{byStatus:{pending:0,processed:0,ignored:1,failed:0},idOnlyIgnored:1,lastEventAt:5}});
   if(url.endsWith('/sales/orders/ord-1/timeline')) return Response.json({order:{id:'ord-1',provider:'generic',externalId:'100',status:'paid',totalCents:100,currency:'EGP',items:[],parked:false,createdAt:1,updatedAt:2},entries:[{kind:'order_created',at:1},{kind:'payment_confirmed',at:2}]});
   if(url.endsWith('/sales/store/events/evt-9/retry')) return Response.json({retried:true,eventId:'evt-9'});
   if(url.includes('/sales/catalog?limit=')) return Response.json({items:[{sku:'p1',name:'Shoe',category:'general',priceCents:100,currency:'EGP',stockCount:2,benefits:[],imageUrls:['https://x.example/p1.jpg'],source:'feed',feedSourceId:'src-1'}]});
   return Response.json({error:'unexpected'}, {status:500});
  };
  const runs=await salesAgentApi.listSyncRuns(scope,'src-1');
  assert.equal(runs.runs[0].rejections[0].reason,'currency mismatch');
  const events=await salesAgentApi.listStoreEvents(scope);
  assert.equal(events.summary.idOnlyIgnored,1);
  const timeline=await salesAgentApi.orderTimeline(scope,'ord-1');
  assert.equal(timeline.entries.length,2);
  const retried=await salesAgentApi.retryStoreEvent(scope,'evt-9');
  assert.equal(retried.retried,true);
  const items=await salesAgentApi.catalogItems(scope);
  assert.equal(items.items[0].feedSourceId,'src-1');
  for(const call of seen){
   assert.equal(call.token,scope.token);
   assert.ok(!call.url.includes(scope.token));
  }
  assert.deepEqual(seen.map((c)=>c.url),[
   '/api/brands/brand-a/sales/catalog/sync-runs?sourceId=src-1',
   '/api/brands/brand-a/sales/store/events',
   '/api/brands/brand-a/sales/orders/ord-1/timeline',
   '/api/brands/brand-a/sales/store/events/evt-9/retry',
   '/api/brands/brand-a/sales/catalog?limit=500',
  ]);
  globalThis.fetch=async()=>Response.json({events:'nope'});
  await assert.rejects(salesAgentApi.listStoreEvents(scope),/invalid response body/);
 } finally {globalThis.fetch=original;}
});
