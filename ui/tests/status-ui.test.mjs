import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
const vite=await createServer({root:fileURLToPath(new URL('..',import.meta.url)),configFile:false,server:{middlewareMode:true},appType:'custom'});
after(()=>vite.close());
const {LocaleProvider}=await vite.ssrLoadModule('/src/i18n.tsx');
const page=await vite.ssrLoadModule('/src/components/StatusPage.tsx');
void test('status page exposes compose, segment preview, and honest empty state',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(page.StatusPage,{onClose:()=>{}})));
 assert.match(html,/WhatsApp Status/);
 assert.match(html,/New post/);
 assert.match(html,/Preview audience/);
 assert.match(html,/Post now/);
 assert.match(html,/<output[^>]*>Loading…<\/output>/);
});
void test('status page renders in Arabic with the opt-out promise',()=>{
 const html=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'ar'},React.createElement(page.StatusPage,{onClose:()=>{}})));
 assert.match(html,/حالة واتساب/);
 assert.match(html,/منشور جديد/);
 assert.match(html,/مستبعدون دائمًا/);
});
void test('status page uses the shared page frame, names fonts and labels stages in both languages',()=>{
 const en=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'en'},React.createElement(page.StatusPage,{onClose:()=>{}})));
 const ar=renderToStaticMarkup(React.createElement(LocaleProvider,{initial:'ar'},React.createElement(page.StatusPage,{onClose:()=>{}})));
 assert.match(en,/<main class="wa-broadcast-page bs-page" dir="ltr"/);
 assert.match(en,/<header class="wa-broadcast-header">[\s\S]*Back to chats/);
 assert.match(en,/<option value="0"[^>]*>Default font<\/option>/);
 assert.match(en,/<option value="5">Style 6<\/option>/);
 assert.doesNotMatch(en,/<select multiple/);
 for (const label of ['Lead','Qualified','Customer']) assert.ok(en.includes(`<input type="checkbox"/>${label}</label>`),label);
 assert.match(ar,/<main class="wa-broadcast-page bs-page" dir="rtl"/);
 for (const label of ['عميل محتمل','مؤهل','عميل']) assert.ok(ar.includes(`<input type="checkbox"/>${label}</label>`),label);
});
