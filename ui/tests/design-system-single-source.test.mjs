import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

/** #263: the dashboard runs on Tailwind tokens, radix-ui and lucide-react; Lobe, motion, Astryx and StyleX are gone. */
const root = fileURLToPath(new URL('..', import.meta.url));
const REMOVED = ['@lobehub/ui', '@lobehub/icons', '@lobehub/fluent-emoji', 'motion', '@astryxdesign/core', '@astryxdesign/theme-neutral', '@astryxdesign/cli', '@stylexjs/stylex'];

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(?:tsx?|css)$/.test(name) ? [path] : [];
  });
}

await test('removed UI packages stay out of package.json and ui/src (#263)', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const name of REMOVED) assert.equal(declared[name], undefined, `${name} is declared again`);
  const offenders = sources(join(root, 'src')).filter((file) =>
    /from ['"](?:@lobehub\/|@astryxdesign\/|@stylexjs\/|motion(?:\/|['"]))|@import ['"](?:@lobehub|@astryxdesign)\/|data-astryx/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, []);
});

const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });
const { ChatAvatar } = await vite.ssrLoadModule('/src/components/ChatAvatar.tsx');
const { StatusDot } = await vite.ssrLoadModule('/src/components/ui/status-dot.tsx');

await test('chat avatar uses a plain decorative image that sends no referrer (#263)', () => {
  const chat = { id: '1@s.whatsapp.net', name: 'Nour', avatarUrl: 'https://pps.whatsapp.net/v/t61/photo.jpg', isGroup: false };
  const markup = renderToStaticMarkup(createElement(ChatAvatar, { chat, variant: 'chat' }));
  assert.match(markup, /<span class="wa-avatar wa-avatar-chat" aria-hidden="true"><img /);
  assert.match(markup, /alt=""/);
  assert.match(markup, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/);
  assert.match(markup, /loading="lazy"/);
  const initial = renderToStaticMarkup(createElement(ChatAvatar, { chat: { ...chat, avatarUrl: undefined, name: 'نور' }, variant: 'thread' }));
  assert.match(initial, /wa-avatar-thread[^>]*>ن<\/span>/);
});


await test('status dot carries its state as screen-reader text on the dashboard tokens (#263)', () => {
  const live = renderToStaticMarkup(createElement(StatusDot, { variant: 'success', label: 'Linked device: connected' }));
  assert.equal(live, '<span class="wa-status-dot is-success"><span class="sr-only">Linked device: connected</span></span>');
  const pending = renderToStaticMarkup(createElement(StatusDot, { variant: 'neutral', label: 'Connecting', isPulsing: true }));
  assert.match(pending, /class="wa-status-dot is-neutral is-pulsing"/);
});
