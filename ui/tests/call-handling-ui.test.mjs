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
const { ChatThread } = await vite.ssrLoadModule('/src/components/ChatThread.tsx');
const { PersonaSettingsPage } = await vite.ssrLoadModule('/src/components/PersonaSettingsPage.tsx');
const render = (language, C, props) => renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(C, props)));
const noop = () => {};
const noopAsync = async () => {};

const chat = { id: '1@s.whatsapp.net', name: 'Caller', unreadCount: 1, isGroup: false, agentMode: 'autopilot', conversationStatus: 'open' };
const callMessage = {
  id: 'call:c-1', chatId: chat.id, sender: chat.id, text: '📞 مكالمة صوتية فائتة',
  timestamp: 1_700_000_000_000, isFromMe: false, type: 'call', status: 'delivered',
};
const textMessage = {
  id: 'm-1', chatId: chat.id, sender: chat.id, text: 'hello',
  timestamp: 1_700_000_060_000, isFromMe: false, type: 'text', status: 'delivered',
};

await test('#500 call entries render as timeline markers, not bubbles', () => {
  const html = render('ar', ChatThread, {
    chat,
    messages: [callMessage, textMessage],
    onSendMessage: noopAsync,
    onRetrySendIntent: noopAsync,
    onSendReaction: noopAsync,
    onChangeMode: noopAsync,
    onBack: noop,
    onOpenInspector: noop,
  });
  assert.match(html, /wa-call-marker/);
  assert.match(html, /مكالمة صوتية فائتة/);
  // The call marker carries no bubble; the text message still renders as one.
  assert.equal((html.match(/wa-bubble/g) ?? []).length, 1);
});

await test('#500 answered calls use the answered marker icon path', () => {
  const html = render('ar', ChatThread, {
    chat,
    messages: [{ ...callMessage, id: 'call:c-2', text: '📞 مكالمة فيديو تم الرد عليها (1:00)' }],
    onSendMessage: noopAsync,
    onRetrySendIntent: noopAsync,
    onSendReaction: noopAsync,
    onChangeMode: noopAsync,
    onBack: noop,
    onOpenInspector: noop,
  });
  assert.match(html, /wa-call-marker/);
  assert.match(html, /تم الرد عليها/);
});

const persona = {
  name: 'Assistant', language: 'ar-EG', tone: 'مهني', systemPrompt: 'prompt', rules: ['rule'],
  model: 'gemini-4-argon', temperature: 0.7, minConfidence: 0.8, simulateTypingDelay: true,
  minTypingDelayMs: 2000, maxTypingDelayMs: 5000,
  callAutoReject: true, callFallbackText: 'بنرد على الرسايل هنا', callFallbackCooldownMinutes: 30,
};

await test('#500 settings expose the call controls with saved values', () => {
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
    assert.match(html, /Incoming calls/);
    assert.match(html, /Auto-reject calls/);
    assert.match(html, /بنرد على الرسايل هنا/);
    assert.match(html, /Recent calls/);
    assert.match(html, /value="30"/);
  } finally {
    delete globalThis.window;
  }
});

await test('#1057 settings offer the voice-note fallback and show its wording only when a voice mode is chosen', () => {
  globalThis.window = {
    location: { pathname: '/settings/models' },
    history: { pushState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  const renderWith = (overrides) => render('en', PersonaSettingsPage, {
    onClose: noop,
    onSave: async (next) => next,
    initialPersona: { ...persona, ...overrides },
    personaConfigured: true,
  });
  try {
    const textOnly = renderWith({});
    assert.match(textOnly, /How to answer a missed call/);
    assert.match(textOnly, /Voice note in the assistant voice/);
    assert.doesNotMatch(textOnly, /What the voice note says/);
    const voice = renderWith({ callFallbackMode: 'voice+text', callFallbackVoiceText: 'أهلاً، ده المساعد الآلي' });
    assert.match(voice, /What the voice note says/);
    assert.match(voice, /أهلاً، ده المساعد الآلي/);
    assert.match(voice, /maxLength="240"/);
    assert.match(voice, /<option value="voice\+text" selected="">/);
  } finally {
    delete globalThis.window;
  }
});
