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
const {EvolutionPanel,FlywheelProposalRow}=await vite.ssrLoadModule('/src/components/EvolutionPanel.tsx');

const proposal={id:'p1',failureClass:'grounding.ungrounded_assertion',scope:'agent',targetSurface:'prompt',targetRef:'prompt:current',bullet:'State delivery facts only when approved excerpts support them.',expectedEffect:'Fewer ungrounded assertions.',risk:'Low.',evidenceTurnIds:['t1','t2'],state:'proposed',createdAt:1700000000000};
const reason='Apply is slice 2 of #458: proposals stay records until the owner-gated apply path ships.';

await test('Evolution panel renders the gaps section in Arabic and English',()=>{
 const ar=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'ar'},React.createElement(EvolutionPanel)));
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(EvolutionPanel)));
 assert.match(ar,/تطور المساعد/);
 assert.match(en,/Assistant evolution/);
 assert.match(en,/Nothing applies itself/);
});

await test('Proposal row: review actions enabled, apply disabled with the slice-2 reason',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal,applyDisabledReason:reason,busy:false,onReview:()=>{}})));
 assert.match(en,/Mark reviewed/);
 assert.match(en,/Reject/);
 assert.match(en,/Awaiting review/);
 assert.match(en,/2 turns/);
 assert.match(en,/disabled[^>]*>Apply</);
 assert.match(en,/slice 2 of #458/);
 assert.match(en,/aria-describedby="flywheel-apply-reason-p1"/);
});

await test('Reviewed proposals no longer offer review actions',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(FlywheelProposalRow,{proposal:{...proposal,state:'reviewed'},applyDisabledReason:reason,busy:false,onReview:()=>{}})));
 assert.match(en,/Reviewed/);
 assert.match(en,/disabled[^>]*>Mark reviewed</);
});
