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
  replyDelayMinSeconds: 10, replyDelayMaxSeconds: 60,
  presenceAwareTurnTaking: true, presenceMode: 'online_when_replying',
};

function renderSettings(nextPersona) {
  globalThis.window = {
    location: { pathname: '/settings/models' },
    history: { pushState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  try {
    return render('en', PersonaSettingsPage, {
      onClose: noop,
      onSave: async (next) => next,
      initialPersona: nextPersona,
      personaConfigured: true,
    });
  } finally {
    delete globalThis.window;
  }
}

await test('#508 settings expose the reply-delay range with saved values, distinct from typing simulation', () => {
  const html = renderSettings(persona);
  assert.match(html, /Wait before replying — minimum \(seconds\)/);
  assert.match(html, /Wait before replying — maximum \(seconds\)/);
  assert.match(html, /value="10"/);
  assert.match(html, /value="60"/);
  assert.match(html, /not the wait before replying/);
  assert.match(html, /Wait while the customer types/);
  assert.match(html, /Online only while replying/);
});

await test('#508 settings warn inline when the delay minimum exceeds the maximum', () => {
  const html = renderSettings({ ...persona, replyDelayMinSeconds: 90 });
  assert.match(html, /minimum exceeds the maximum/);
});
