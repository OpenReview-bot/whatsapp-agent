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
const {FollowUpConfigWarningBanner}=await vite.ssrLoadModule('/src/components/PipelineIntelligencePanel.tsx');
const {salesAgentApi}=await vite.ssrLoadModule('/src/api/client.ts');
const scope={brandId:'brand-a',token:['fixture','owner'].join('-')};
const missing={code:'missing_template',reason:'no_followup_template',message:'Sales follow-ups are enabled but no follow-up template is configured, so no follow-up will be scheduled. Set an approved Meta template name to enable follow-ups.',field:'followUpTemplate'};
const invalid={code:'invalid_template',reason:'invalid_followup_template',message:'The configured follow-up template is not a valid Meta template name (a lowercase letter, then lowercase letters, digits or underscores), so no follow-up will be scheduled.',field:'followUpTemplate'};

await test('banner renders an alert with a template fix when the warning is present',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FollowUpConfigWarningBanner,{warning:missing,onSave:async()=>{}})));
 assert.match(en,/role="alert"/);
 assert.match(en,/Sales follow-ups are not configured/);
 assert.match(en,/Meta template name/);
 assert.match(en,/Save template/);
 const ar=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'ar'},React.createElement(FollowUpConfigWarningBanner,{warning:missing,onSave:async()=>{}})));
 assert.match(ar,/role="alert"/);
 assert.match(ar,/متابعات المبيعات غير مهيأة/);
});

await test('banner names the invalid-template case distinctly',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FollowUpConfigWarningBanner,{warning:invalid,onSave:async()=>{}})));
 assert.match(en,/role="alert"/);
 assert.match(en,/not a valid Meta template name/);
});

await test('banner renders nothing once the warning clears',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FollowUpConfigWarningBanner,{warning:null,onSave:async()=>{}})));
 assert.doesNotMatch(en,/role="alert"/);
 assert.doesNotMatch(en,/Save template/);
});

await test('sales config client carries the warning and saves the template fix',async()=>{
 const original=globalThis.fetch;
 const config={brandId:'brand-a',enabled:true,personaStyle:'consultative_closer',dialect:'ar-EG',maxDiscountPct:10,requireApprovalAboveCents:500000,autoFollowUpHours:24,followUpTemplate:'',valueProposition:'v',guaranteeStatement:'g',updatedAt:1,followUpConfigWarning:missing};
 try{
  globalThis.fetch=async (url,init)=>{
   assert.equal(url,'/api/brands/brand-a/sales/config');
   assert.equal(new Headers(init.headers).get('x-agent-owner-token'),scope.token);
   assert.ok(!url.includes(scope.token));
   if(init.method==='PUT'){
    assert.deepEqual(JSON.parse(init.body),{followUpTemplate:'sales_followup'});
    return Response.json({config:{...config,followUpTemplate:'sales_followup',followUpConfigWarning:null}});
   }
   return Response.json({config});
  };
  const loaded=await salesAgentApi.getConfig(scope);
  assert.deepEqual(loaded.config.followUpConfigWarning,missing);
  const saved=await salesAgentApi.saveConfig(scope,{followUpTemplate:'sales_followup'});
  assert.equal(saved.config.followUpConfigWarning,null);
 } finally {globalThis.fetch=original;}
});
