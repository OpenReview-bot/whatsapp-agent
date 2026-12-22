import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(async () => { await vite.close(); });

const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const { TeamRuntimeControlsPanel } = await vite.ssrLoadModule('/src/components/team-coordinator/TeamRuntimeControlsPanel.tsx');
const { FollowUpTaskLink } = await vite.ssrLoadModule('/src/components/team-coordinator/FollowUpTaskLink.tsx');
const { TeamProposalsPanel } = await vite.ssrLoadModule('/src/components/team-coordinator/TeamProposalsPanel.tsx');

const projectId = '30000000-0000-4000-8000-000000000001';
const objectiveId = '30000000-0000-4000-8000-000000000002';
const taskId = '30000000-0000-4000-8000-000000000003';

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

await test('runtime controls panel starts loading and explains the closed defaults (#260 slice 4)', () => {
  const en = render(TeamRuntimeControlsPanel, { projectId });
  assert.match(en, /Team message delivery controls/);
  assert.match(en, /Every project starts closed/);
  assert.match(en, /Loading/);
  const ar = render(TeamRuntimeControlsPanel, { projectId }, 'ar');
  assert.match(ar, /إعدادات إرسال رسائل الفريق/);
});

await test('follow-up link control renders a labelled section while loading (#260 slice 4)', () => {
  const markup = render(FollowUpTaskLink, { projectId, objectiveId, taskId });
  assert.match(markup, /aria-label="Link a WhatsApp follow-up to this task"/);
  assert.match(markup, /WhatsApp follow-up for this task/);
  assert.doesNotMatch(markup, /<select/);
});

await test('team proposals panel shows a loading state before the list arrives (#260 slice 4)', () => {
  const markup = render(TeamProposalsPanel, {});
  assert.match(markup, /Linked follow-up messages waiting for your approval/);
  assert.match(markup, /Loading/);
});
