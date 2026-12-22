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
