import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// #948: the limits in force, in one place. The panel prints what the server computed and
// says so plainly when a source is not wired, rather than showing a zero.
const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { OperatingLimitsView } = await vite.ssrLoadModule('/src/components/OperatingLimitsPanel.tsx');

const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const render = (language, limits) =>
  text(renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, React.createElement(OperatingLimitsView, { limits, now: 1000 }))));

const FULL = {
  asOf: 1000,
  sends: {
    perMinute: 20, usedMinute: 5, remainingMinute: 15,
    perHour: 120, usedHour: 60, remainingHour: 60,
    perDay: 400, usedDay: 401, remainingDay: 0,
    paused: false, heldCount: 2,
  },
  autopilotReplyCap: { cap: 40, chatsAtCap: [{ chatId: 'c1', used: 40, cap: 40, expiresAt: 5000 }] },
  budgets: [{
    scopeType: 'workspace', scopeId: 'default', windowKind: 'daily',
    limitMicroUsd: 5_000_000, spentMicroUsd: 5_000_000, remainingMicroUsd: 0,
    status: 'exhausted', resetsAt: 99999,
  }],
};

await test('#948 the view shows what is left in each send window', () => {
  const english = render('en', FULL);
  assert.match(english, /Left this minute 15\/20/);
  assert.match(english, /Left this hour 60\/120/);
  assert.match(english, /Left today 0\/400/);
  assert.match(english, /Messages held in the queue 2/);
});

await test('#948 the view names the chats the autopilot cap is holding, and how the cap is counted', () => {
  const english = render('en', FULL);
  assert.match(english, /Autopilot reply cap per chat/);
  assert.match(english, /c1/);
  assert.match(english, /40\/40/);
  assert.match(english, /counts from your last reply in that chat, not per calendar day/);
});

await test('#948 the view marks an exhausted budget and shows when it resets', () => {
  const english = render('en', FULL);
  assert.match(english, /Budget policies/);
  assert.match(english, /exhausted/);
  assert.match(english, /resets/);
});

await test('#948 an unwired source says so instead of showing zero', () => {
  const english = render('en', { asOf: 1000, sends: null, autopilotReplyCap: { cap: null, chatsAtCap: [] }, budgets: [] });
  assert.match(english, /Send limits are not available in this runtime/);
  assert.match(english, /No autopilot reply cap is configured/);
  assert.match(english, /No budget policies are set/);
  assert.doesNotMatch(english, /0\/20/);
});

await test('#973 an unreadable budget source does not print as "no policies"', () => {
  const unavailable = render('en', { asOf: 1000, sends: null, autopilotReplyCap: { cap: null, chatsAtCap: [] }, budgets: null });
  const empty = render('en', { asOf: 1000, sends: null, autopilotReplyCap: { cap: null, chatsAtCap: [] }, budgets: [] });
  assert.match(unavailable, /Budget limits are not available in this runtime/);
  assert.match(empty, /No budget policies are set/);
  assert.notEqual(unavailable, empty);
});

await test('#948 the view reads in Arabic too', () => {
  const arabic = render('ar', FULL);
  assert.match(arabic, /الحدود الشغالة دلوقتي/);
  assert.match(arabic, /حد ردود الأوتوبايلوت للمحادثة/);
  assert.match(arabic, /حدود الميزانية/);
  assert.match(arabic, /خلص/);
});
