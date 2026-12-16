import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const agenda = await vite.ssrLoadModule('/src/components/AgendaPanel.tsx');

const TZ = 'Africa/Cairo';
const monday = Date.parse('2026-12-21T07:00:00Z'); // 09:00 Cairo
const render = (over = {}) => renderToStaticMarkup(createElement(agenda.AgendaPanel, {
  appointments: [
    { id: 'a1', serviceId: 'consult', providerId: 'dr-a', contactId: 'c1', startMs: monday, endMs: monday + 1800000, status: 'confirmed' },
    { id: 'a2', serviceId: 'consult', providerId: 'dr-b', contactId: 'c2', startMs: monday + 3600000, endMs: monday + 5400000, status: 'held' },
    { id: 'a3', serviceId: 'consult', providerId: 'dr-a', contactId: 'c3', startMs: monday + 7200000, endMs: monday + 9000000, status: 'cancelled' },
  ],
  waitlist: [{ id: 'w1', serviceId: 'consult', contactId: 'c9', urgency: 7, status: 'waiting' }],
  timeZone: TZ,
  weekStartMs: monday,
  serviceNames: { consult: 'Consultation' },
  ...over,
}));

void test('agenda grid renders week in business tz, hides cancelled, shows waitlist', () => {
  const html = render();
  assert.match(html, /class="agenda-panel"/);
  assert.match(html, /role="grid"/);
  assert.match(html, /09:00/);
  assert.match(html, /Consultation/);
  assert.match(html, /Confirmed/);
  assert.match(html, /Held/);
  assert.doesNotMatch(html, /data-status="cancelled"/);
  assert.match(html, /Waitlist/);
  assert.match(html, /urgency 7/);
  assert.match(html, /Africa\/Cairo/);
  assert.match(html, /Filter by provider/);
});

void test('empty week says so instead of rendering a blank grid', () => {
  const html = render({ appointments: [], waitlist: [] });
  assert.match(html, /No appointments/);
  assert.match(html, /Waitlist is empty/);
});
