import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { readComposerDraft, stashComposerDraft, clearComposerDraft } = await vite.ssrLoadModule('/src/lib/composer-drafts.ts');

await test('#922 a chat gets back exactly the text typed in it', () => {
  stashComposerDraft('a@s.whatsapp.net', 'السعر  كام؟\nوالتوصيل');
  stashComposerDraft('b@s.whatsapp.net', 'for B');
  assert.equal(readComposerDraft('a@s.whatsapp.net'), 'السعر  كام؟\nوالتوصيل');
  assert.equal(readComposerDraft('b@s.whatsapp.net'), 'for B');
  assert.equal(readComposerDraft('c@s.whatsapp.net'), '');
  assert.equal(readComposerDraft(undefined), '');
});

await test('#922 whitespace-only text is not kept as a draft', () => {
  stashComposerDraft('a@s.whatsapp.net', '   \n ');
  assert.equal(readComposerDraft('a@s.whatsapp.net'), '');
});

await test('#922 a sent text does not come back as a draft after switching away', () => {
  stashComposerDraft('d@s.whatsapp.net', 'sending this');
  clearComposerDraft('d@s.whatsapp.net');
  assert.equal(readComposerDraft('d@s.whatsapp.net'), '');
});
