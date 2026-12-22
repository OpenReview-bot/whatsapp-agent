import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { PersonaSettingsPage } = await vite.ssrLoadModule('/src/components/PersonaSettingsPage.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};

const persona = {
  name: 'Assistant', language: 'ar-EG', tone: 'مهني', systemPrompt: 'prompt', rules: ['rule'],
  model: 'gemini-4-argon', temperature: 0.7, minConfidence: 0.8, simulateTypingDelay: true,
  minTypingDelayMs: 2000, maxTypingDelayMs: 5000,
  whatsappVerificationEnabled: true,
  whatsappVerificationPositiveTtlDays: 45,
  whatsappVerificationNegativeTtlDays: 3,
};

await test('#493 settings expose the verification controls with saved values', () => {
  globalThis.window = {
    location: { pathname: '/settings/models' },
    history: { pushState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  try {
    const html = render('en', PersonaSettingsPage, {
      onClose: noop,
      onSave: async (next) => next,
      initialPersona: persona,
      personaConfigured: true,
    });
    assert.match(html, /WhatsApp number verification/);
    assert.match(html, /Verify before sending/);
    assert.match(html, /value="45"/);
    assert.match(html, /value="3"/);
    assert.match(html, /Verification cache/);
    assert.match(html, /Recheck a number/);
    assert.match(html, /Check now/);
  } finally {
    delete globalThis.window;
  }
});

await test('#493 verification controls render in Arabic', () => {
  globalThis.window = {
    location: { pathname: '/settings/models' },
    history: { pushState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  try {
    const html = render('ar', PersonaSettingsPage, {
      onClose: noop,
      onSave: async (next) => next,
      initialPersona: persona,
      personaConfigured: true,
    });
    assert.match(html, /التحقق من أرقام واتساب/);
    assert.match(html, /التحقق قبل الإرسال/);
    assert.match(html, /إعادة فحص رقم/);
  } finally {
    delete globalThis.window;
  }
});
