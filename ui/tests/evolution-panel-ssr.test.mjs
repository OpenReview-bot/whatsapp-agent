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
const {EvolutionPanel,FlywheelProposalRow,FlywheelLessonRow,FlywheelTraceViewer}=await vite.ssrLoadModule('/src/components/EvolutionPanel.tsx');

const proposal={id:'p1',failureClass:'grounding.ungrounded_assertion',scope:'agent',targetSurface:'prompt',targetRef:'prompt:current',bullet:'State delivery facts only when approved excerpts support them.',expectedEffect:'Fewer ungrounded assertions.',risk:'Low.',evidenceTurnIds:['t1','t2'],state:'proposed',createdAt:1700000000000};
const reason='The apply service is not wired in this runtime profile.';
const lesson={id:'l1',proposalId:'p1',failureClass:'grounding.ungrounded_assertion',scope:'agent',targetSurface:'prompt',mechanism:'prompt_version',bullet:'State delivery facts only when approved excerpts support them.',state:'active',appliedBy:'owner',appliedAt:1700000000000,reviewBy:1702592000000,baseline:{judged:4,failures:1},gate:{outcome:'pass',failingCaseIds:[],detail:'clean',overridden:false}};

await test('Evolution panel renders the gaps section in Arabic and English',()=>{
 const ar=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'ar'},React.createElement(EvolutionPanel)));
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(EvolutionPanel)));
 assert.match(ar,/تطور المساعد/);
 assert.match(en,/Assistant evolution/);
 assert.match(en,/Nothing applies itself/);
});

await test('Proposal row: apply enabled when the service is wired, disabled with reason otherwise',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal,applyEnabled:true,applyDisabledReason:'',busy:false,onReview:()=>{},onApply:async()=>({outcome:'applied',proposal})})));
 assert.match(en,/Mark reviewed/);
 assert.match(en,/Reject/);
 assert.match(en,/Awaiting review/);
 assert.match(en,/2 turns/);
 assert.match(en,/>Apply</);
 assert.doesNotMatch(en,/disabled[^>]*>Apply</);
 const off=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal,applyEnabled:false,applyDisabledReason:reason,busy:false,onReview:()=>{},onApply:async()=>({outcome:'applied',proposal})})));
 assert.match(off,/disabled[^>]*>Apply</);
 assert.match(off,/not wired in this runtime profile/);
 assert.match(off,/aria-describedby="flywheel-apply-reason-p1"/);
});

await test('Reviewed proposals no longer offer review actions; applied proposals are labeled',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal:{...proposal,state:'reviewed'},applyEnabled:true,applyDisabledReason:'',busy:false,onReview:()=>{},onApply:async()=>({outcome:'applied',proposal})})));
 assert.match(en,/Reviewed/);
 assert.match(en,/disabled[^>]*>Mark reviewed</);
 const applied=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal:{...proposal,state:'applied'},applyEnabled:true,applyDisabledReason:'',busy:false,onReview:()=>{},onApply:async()=>({outcome:'applied',proposal})})));
 assert.match(applied,/Applied/);
 assert.match(applied,/disabled[^>]*>Apply</);
});

await test('Lesson row: active lesson offers revert and shows baseline, gate, audit',()=>{
 const audit=[{id:'a1',proposalId:'p1',lessonId:'l1',action:'applied',actor:'owner',detail:'Applied as prompt_version',at:1700000000000}];
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelLessonRow,{lesson,audit,busy:false,now:1700000000000,onRevert:()=>{}})));
 assert.match(en,/New prompt version/);
 assert.match(en,/Active/);
 assert.match(en,/Baseline: 1\/4 failures/);
 assert.match(en,/Gate: pass/);
 assert.match(en,/Revert lesson/);
 assert.match(en,/Audit trail/);
 const regressed=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelLessonRow,{lesson:{...lesson,regressionSuspectedAt:1701000000000},audit:[],busy:false,now:1700000000000,onRevert:()=>{}})));
 assert.match(regressed,/failure rate worsened/);
 const reverted=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelLessonRow,{lesson:{...lesson,state:'reverted'},audit:[],busy:false,now:1700000000000,onRevert:()=>{}})));
 assert.match(reverted,/Reverted/);
 assert.doesNotMatch(reverted,/Revert lesson/);
});

await test('Trace viewer renders a recorded trace with route, stage, and missing sources',()=>{
 const trace={completeness:'reconstructed',chatId:'c1',inboundMessageId:'in-1',replyTimestamp:1700000000000,consultState:'evidence',consultHits:2,knowledgeSourceIds:['faq@v3'],factRefs:[{key:'city',valueHash:'abc'}],lessonIds:['l1'],route:{tier:'standard',selectedModel:'gemini-4-argon',source:'orchestrator',confidence:0.9,outcome:'matched',preferenceApplied:false},stageAtReply:'qualified',missingSources:['prompt_version']};
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelTraceViewer,{initialTrace:trace})));
 assert.match(en,/Grounding trace for a past reply/);
 assert.match(en,/Reconstructed trace/);
 assert.match(en,/standard · gemini-4-argon/);
 assert.match(en,/Stage: qualified/);
 assert.match(en,/prompt_version/);
 assert.doesNotMatch(en,/Delivery takes two days/);
});

await test('Router lesson row labels the tier-preference mechanism',()=>{
 const routerLesson={...lesson,id:'l2',mechanism:'router_preference',targetSurface:'router',routerPreference:{kind:'tier_floor',tier:'complex'}};
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelLessonRow,{lesson:routerLesson,audit:[],busy:false,now:1700000000000,onRevert:()=>{}})));
 assert.match(en,/Router tier preference/);
 assert.match(en,/Revert lesson/);
});
