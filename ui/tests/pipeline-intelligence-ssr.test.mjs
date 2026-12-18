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
const {PipelineIntelligencePanel}=await vite.ssrLoadModule('/src/components/PipelineIntelligencePanel.tsx');
const {salesAgentApi}=await vite.ssrLoadModule('/src/api/client.ts');
const scope={brandId:'brand-a',token:['fixture','owner'].join('-')};

await test('Pipeline intelligence tab is reachable from the customization workspace',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(BrandWorkspace,{scope,initial:{sources:[],tools:[],conflicts:[]}})));
 assert.match(html,/Pipeline intelligence/);
});

await test('Pipeline panel renders an honest loading state before data arrives',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(PipelineIntelligencePanel,{scope})));
 assert.match(html,/Loading pipeline intelligence/);
});

await test('salesAgentApi.intelligence validates the forecast contract and keeps the token in a header',async()=>{
 const original=globalThis.fetch;
 const payload={
  forecast:{generatedAt:1,currencies:[{currency:'EGP',openDeals:1,openValueCents:1000,weightedCents:600,recurringMonthlyCents:0,recurringWeightedMonthlyCents:0,buckets:[],semProbabilidade:{deals:0,valueCents:0},semData:{deals:0,valueCents:0,weightedCents:0},semValor:{deals:0}}],warnings:[]},
  calibration:[],intentCalibration:{deciles:[],driftFlagged:false,sampleSize:0},losses:[],
  atRisk:[{chatId:'201000000465@s.whatsapp.net',stage:'closing',risks:[{code:'cooling',days:10,severity:'high'}],severityScore:7.8,alert:{severity:'critical',severityScore:7.8,alertCount:1,lastAlertedAt:5}}],
  radarAlerts:[{brandId:'brand-a',chatId:'201000000465@s.whatsapp.net',status:'active',severity:'critical',severityScore:7.8,peakSeverityScore:7.8,risks:[{code:'cooling',days:10,severity:'high'}],stage:'closing',firstRaisedAt:5,lastEvaluatedAt:5,lastAlertedAt:5,alertCount:1}],
  settings:{brandId:'brand-a',stageProbabilities:{closing:60},probabilitySource:'stage',calibrationWindowDays:180,calibrationSampleFloor:5,coolingDays:{closing:3},quoteValidityDays:7,stageChecklists:{},radarAlerts:{enabled:true,minSeverityScore:3,cooldownMinutes:1440},updatedAt:0},
  lossReasons:[],inbox:[]
 };
 try{
  globalThis.fetch=async (url,init)=>{
   assert.equal(url,'/api/brands/brand-a/sales/pipeline/intelligence');
   assert.equal(new Headers(init.headers).get('x-agent-owner-token'),scope.token);
   assert.ok(!url.includes(scope.token));
   return Response.json(payload);
  };
  assert.deepEqual(await salesAgentApi.intelligence(scope),payload);
  globalThis.fetch=async()=>Response.json({forecast:{currencies:'nope'}});
  await assert.rejects(salesAgentApi.intelligence(scope),/invalid response body/);
 } finally {globalThis.fetch=original;}
});

await test('savePipelineSettings sends radar alert controls in the settings PUT body',async()=>{
 const original=globalThis.fetch;
 try{
  globalThis.fetch=async (url,init)=>{
   assert.equal(url,'/api/brands/brand-a/sales/pipeline/settings');
   assert.equal(init.method,'PUT');
   assert.equal(new Headers(init.headers).get('x-agent-owner-token'),scope.token);
   const body=JSON.parse(init.body);
   assert.deepEqual(body.radarAlerts,{enabled:true,minSeverityScore:2.5,cooldownMinutes:90});
   return Response.json({settings:{brandId:'brand-a',radarAlerts:body.radarAlerts}});
  };
  const saved=await salesAgentApi.savePipelineSettings(scope,{radarAlerts:{enabled:true,minSeverityScore:2.5,cooldownMinutes:90}});
  assert.deepEqual(saved.settings.radarAlerts,{enabled:true,minSeverityScore:2.5,cooldownMinutes:90});
 } finally {globalThis.fetch=original;}
});
