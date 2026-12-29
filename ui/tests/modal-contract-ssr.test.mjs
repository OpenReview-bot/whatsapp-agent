import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { MODAL_INVENTORY, DIALOG_ELEMENT_MODULES } from './modal-inventory.mjs';

// Issue #228 slice 0: SSR-level modal contract. AGENTS.md requires every
// modal to declare dialog semantics (role="dialog", aria-modal="true"), a
// focus trap, Escape dismiss, and overflow-y-auto within
// max-height: min(90dvh, 720px). A native <dialog> element carries the
// dialog role implicitly (ARIA in HTML), and the repo's strict lint gate
// rejects a redundant explicit role on it — so this suite accepts the
// native element as the role declaration and requires an explicit
// role="dialog" from any non-native modal surface. This suite proves the
// semantics half of the contract per modal in both locales inside the
// existing node --test harness; the behavioral half (real focus trap, tab
// order, focus return) is slice 1's browser suite, which consumes
// modal-inventory.mjs unchanged as its checklist.

const uiRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root: uiRoot, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { ToolDialog, ConfirmAction } = await vite.ssrLoadModule('/src/components/ToolDialog.tsx');
const { ContextCompressionModal } = await vite.ssrLoadModule('/src/components/ContextCompressionModal.tsx');
const { PairingModal } = await vite.ssrLoadModule('/src/components/PairingModal.tsx');
const { StickerStudioModal } = await vite.ssrLoadModule('/src/components/StickerStudioModal.tsx');
const { McpConnectorDialog } = await vite.ssrLoadModule('/src/components/McpConnectorDialog.tsx');

const render = (language, component) =>
  renderToStaticMarkup(React.createElement(LocaleProvider, { initial: language }, component));

// Test-only text extraction from our own SSR markup (same approach as
// a11y-ssr.test.mjs): strip tags until stable, then decode the entities
// React escapes in text nodes so headings compare against source strings.
const text = (html) => {
  let out = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
  let previous;
  do {
    previous = out;
    out = out.replace(/<[^>]*>/g, '');
  } while (out !== previous);
  // Single-pass decode: sequential replaces would double-unescape
  // (e.g. "&amp;lt;" -> "&lt;" -> "<").
  const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  return out.replace(/[<>]/g, '')
    .replace(/&(?:amp|lt|gt|quot);|&#39;/g, (entity) => entities[entity])
    .replace(/\s+/g, ' ').trim();
};

const CONTEXT_STATUS = {
  chatId: 'fixture', model: 'default', modelLimitTokens: 100000, targetContextBudget: 32000,
  currentTokens: 500, tokensSaved: 0, compressionRatio: 0, activeFoldsCount: 0,
  tier1Count: 0, tier2Count: 0, tier3Count: 0, rawMessageCount: 20,
  uncompressedMessageCount: 10, preservedRecentCount: 10, nudgeDecision: 'idle'
};

// How each 'render' inventory entry is mounted in SSR. Keys must cover every
// inventory entry with ssr: 'render' (asserted below).
const RENDERERS = {
  'tool-dialog': (language, entry) => React.createElement(ToolDialog, {
    title: entry.heading[language],
    description: language === 'ar' ? 'وصف المسبار' : 'Probe description',
    onClose: () => {},
    footer: React.createElement('button', { type: 'button' }, language === 'ar' ? 'تم' : 'Done')
  }, React.createElement('p', null, language === 'ar' ? 'محتوى المسبار' : 'Probe body')),
  'confirm-action': (language, entry) => React.createElement(ConfirmAction, {
    title: entry.heading[language],
    confirmLabel: language === 'ar' ? 'تأكيد' : 'Confirm',
    onConfirm: () => {},
    onClose: () => {}
  }),
  'context-compression-modal': () => React.createElement(ContextCompressionModal, {
    chatId: 'fixture', status: CONTEXT_STATUS,
    onRefresh: async () => {}, onStatusChange: () => {}, onClose: () => {}
  }),
  'pairing-modal': () => React.createElement(PairingModal, {
    status: { state: 'disconnected', pendingDraftsCount: 0, updatedAt: 0 },
    isOpen: true, onClose: () => {}, onConnect: async () => {}, onDisconnect: async () => {}
  }),
  'sticker-studio-modal': () => React.createElement(StickerStudioModal, { isOpen: true, onClose: () => {} }),
  'mcp-connector-dialog': () => React.createElement(McpConnectorDialog, { presets: [], onClose: () => {}, onSaved: () => {} })
};

function dialogTag(html, entryId, language) {
  // A native <dialog> declares the dialog role implicitly; any other
  // element must declare role="dialog" explicitly to count as the modal.
  const tags = [...html.matchAll(/<(?:dialog|[a-z][a-z0-9]*)\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => tag.startsWith('<dialog') || /\brole="dialog"/.test(tag));
  assert.equal(tags.length, 1, `${entryId} (${language}): expected exactly one modal element, found ${tags.length}`);
  return tags[0];
}

function assertDialogContract(html, entry, language) {
  const tag = dialogTag(html, entry.id, language);
  assert.match(tag, /\baria-modal="true"/, `${entry.id} (${language}): modal must declare aria-modal="true"`);
  assert.match(tag, new RegExp(`\\bdir="${language === 'ar' ? 'rtl' : 'ltr'}"`),
    `${entry.id} (${language}): dialog direction must match the locale`);

  const labelledBy = tag.match(/\baria-labelledby="([^"]+)"/)?.[1];
  const ariaLabel = tag.match(/\baria-label="([^"]+)"/)?.[1];
  assert.ok(labelledBy || ariaLabel, `${entry.id} (${language}): dialog needs an accessible name (aria-labelledby or aria-label)`);
  if (labelledBy) {
    const heading = html.match(new RegExp(`<h([1-6])[^>]*\\bid="${labelledBy}"[^>]*>([\\s\\S]*?)</h\\1>`));
    assert.ok(heading, `${entry.id} (${language}): aria-labelledby="${labelledBy}" must resolve to a heading landmark`);
    assert.equal(text(heading[2]), entry.heading[language],
      `${entry.id} (${language}): heading must render the ${language} string, not a fallback`);
  } else {
    assert.equal(ariaLabel, entry.heading[language], `${entry.id} (${language}): aria-label must be the ${language} heading`);
  }

  const close = html.match(new RegExp(`<button[^>]*aria-label="${entry.closeLabel[language]}"`));
  assert.ok(close, `${entry.id} (${language}): dismiss button with aria-label "${entry.closeLabel[language]}" must render`);
}

for (const entry of MODAL_INVENTORY.filter((candidate) => candidate.ssr === 'render')) {
  await test(`modal contract: ${entry.id} declares dialog semantics in both locales`, () => {
    assert.ok(RENDERERS[entry.id], `${entry.id}: inventory entry has no SSR renderer`);
    for (const language of ['en', 'ar']) {
      assertDialogContract(render(language, RENDERERS[entry.id](language, entry)), entry, language);
    }
  });
}

// Entries whose open state is internal (or client-only) cannot render an
// open dialog in SSR; assert the same contract against the source so a
// semantics regression still fails here, and slice 1 proves live behavior.
function readSource(modulePath) {
  return readFileSync(new URL(`../src/${modulePath}`, import.meta.url), 'utf8');
}

function assertSourceDialogContract(source, entry) {
  // Native <dialog> (implicit dialog role) or an explicit role="dialog"
  // declaration on another element; aria-modal is required either way.
  const dialog = source.match(/<dialog\b[\s\S]*?>/) ?? source.match(/<[a-z][a-z0-9]*\b[^>]*\brole="dialog"[^>]*>/);
  assert.ok(dialog, `${entry.id}: ${entry.module} must render a <dialog> element or declare role="dialog"`);
  assert.match(dialog[0], /\baria-modal="true"/, `${entry.id}: modal must declare aria-modal="true"`);
  const labelledBy = dialog[0].match(/\baria-labelledby="([^"]+)"/)?.[1];
  assert.ok(labelledBy, `${entry.id}: dialog must declare aria-labelledby`);
  const heading = source.match(new RegExp(`<h[1-6][^>]*\\bid="${labelledBy}"[^>]*>\\{tr\\('([^']*)',\\s*'([^']*)'\\)\\}`));
  assert.ok(heading, `${entry.id}: aria-labelledby="${labelledBy}" must resolve to a localized heading in source`);
  assert.equal(heading[1], entry.heading.ar, `${entry.id}: Arabic heading string must match the inventory`);
  assert.equal(heading[2], entry.heading.en, `${entry.id}: English heading string must match the inventory`);
  assert.ok(
    source.includes(`aria-label={tr('${entry.closeLabel.ar}', '${entry.closeLabel.en}')}`) ||
    source.includes(`aria-label={tr('${entry.closeLabel.ar}','${entry.closeLabel.en}')}`),
    `${entry.id}: dismiss button must carry the localized aria-label from the inventory`);
}

for (const entry of MODAL_INVENTORY.filter((candidate) => candidate.ssr === 'static-source')) {
  await test(`modal contract (source): ${entry.id} declares dialog semantics`, () => {
    const source = readSource(entry.module);
    if (entry.kind === 'inline-dialog') {
      assertSourceDialogContract(source, entry);
      if (entry.dismiss === 'useModalDismiss') {
        assert.match(source, /useModalDismiss\(/, `${entry.id}: Escape dismiss + focus trap must be wired via useModalDismiss`);
      } else {
        assert.match(source, /onCancel=/, `${entry.id}: Escape dismiss must be wired via the dialog cancel event`);
        assert.match(source, /showModal\(\)/, `${entry.id}: top-layer modal must open via showModal()`);
      }
    } else {
      // ToolDialog-family instances inherit the rendered contract proven
      // above; assert the instance is really mounted through the primitive.
      assert.match(source, /<ConfirmAction\b/, `${entry.id}: ${entry.module} must mount ConfirmAction`);
    }
  });
}

await test('modal inventory covers every dialog surface in ui/src', () => {
  const srcRoot = new URL('../src/', import.meta.url);
  const modules = [];
  const walk = (dir, prefix) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) walk(new URL(`${item.name}/`, dir), `${prefix}${item.name}/`);
      else if (/\.(tsx|ts)$/.test(item.name)) modules.push(`${prefix}${item.name}`);
    }
  };
  walk(srcRoot, '');

  const inventoryModules = new Set(MODAL_INVENTORY.map((entry) => entry.module));
  const confirmCallers = new Set(MODAL_INVENTORY.flatMap((entry) => entry.callers ?? []));
  // The queue host and its state module mention confirmDialog() as
  // infrastructure (definition + doc comment), not as call sites.
  const confirmInfra = new Set([
    ...MODAL_INVENTORY.filter((entry) => entry.kind === 'confirm-queue').map((entry) => entry.module),
    'components/confirm.ts'
  ]);

  for (const modulePath of modules) {
    const source = readSource(modulePath);
    // (?<!\[) keeps CSS attribute selectors like [role="dialog"] in
    // querySelector strings from counting as a modal declaration.
    if (/<dialog\b/.test(source) || /aria-modal/.test(source) || /(?<!\[)role="dialog"/.test(source)) {
      assert.ok(DIALOG_ELEMENT_MODULES.includes(modulePath),
        `${modulePath} renders a dialog element but is not a known dialog module — add it to modal-inventory.mjs`);
      assert.ok(inventoryModules.has(modulePath), `${modulePath} renders a dialog but has no inventory entry`);
    }
    if (!confirmInfra.has(modulePath) && (/<ToolDialog\b/.test(source) || /<ConfirmAction\b/.test(source))) {
      assert.ok(inventoryModules.has(modulePath),
        `${modulePath} mounts a modal primitive but has no inventory entry — add it to modal-inventory.mjs`);
    }
    if (/\bconfirmDialog\(/.test(source) || /\bconfirmThen\(/.test(source)) {
      assert.ok(confirmCallers.has(modulePath) || confirmInfra.has(modulePath),
        `${modulePath} raises queued confirmations but is not listed as a confirm-host caller in modal-inventory.mjs`);
    }
  }

  for (const entry of MODAL_INVENTORY) {
    assert.ok(modules.includes(entry.module), `${entry.id}: inventory module ${entry.module} does not exist`);
    if (entry.ssr === 'render') assert.ok(RENDERERS[entry.id], `${entry.id}: render entry needs an SSR renderer`);
  }
});
