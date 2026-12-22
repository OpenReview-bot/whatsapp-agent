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
const page = await vite.ssrLoadModule('/src/components/IntegrationsPage.tsx');

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

const digest = 'a'.repeat(64);
const draft = {
  id: '30000000-0000-4000-8000-000000000001', integrationId: 'acme-crm', revision: 2, state: 'current',
  manifest: { id: 'acme-crm', name: 'Acme CRM', capabilities: [], secrets: [], endpoints: [{ ref: 'endpoint:https://api.acme.example/v1' }],
    tools: [{ name: 'find_contact', effect: 'read', endpoint: 'endpoint:https://api.acme.example/v1' }] },
  manifestDigest: digest, risk: [], blocked: false, createdAt: 1_000,
};
const failed = { id: 'v1', verdict: 'failed', manifestDigest: digest, finishedAt: 2_000, checks: [
  { kind: 'endpoint', subject: 'https://api.acme.example/v1', passed: false, code: 'timeout' },
  { kind: 'write-refusal', subject: 'create_contact', passed: true, code: 'ok' },
] };

await test('the page opens on a loading state with a back control (#224)', () => {
  const en = render(page.IntegrationsPage, { onClose: () => {} });
  assert.match(en, /<h1[^>]*>Integrations<\/h1>/);
  assert.match(en, /Loading/);
  assert.match(en, /Back to chats/);
  const ar = render(page.IntegrationsPage, {}, 'ar');
  assert.match(ar, /dir="rtl"/);
  assert.match(ar, /الـ Integrations/);
});

await test('a non-owner sees a denied notice and nothing else (#224 D5)', () => {
  const en = render(page.IntegrationsNotice, { phase: 'denied' });
  assert.match(en, /role="alert"/);
  assert.match(en, /for the owner only/);
  assert.doesNotMatch(en, /button/);
  assert.match(render(page.IntegrationsNotice, { phase: 'denied' }, 'ar'), /للمالك بس/);
  assert.match(render(page.IntegrationsNotice, { phase: 'unavailable', onRetry: () => {} }), /Retry/);
});

await test('a failed sandbox run is announced with each check and keeps activation closed (#224 D4)', () => {
  const en = render(page.SandboxResult, { verification: failed });
  assert.match(en, /role="alert"/);
  assert.match(en, /Activation stays closed/);
  assert.match(en, /No answer in time/);
  assert.match(en, /Passed/);
  const ar = render(page.SandboxResult, { verification: failed }, 'ar');
  assert.match(ar, /الفحص الآمن فشل/);
  assert.match(render(page.SandboxResult, { verification: null }), /No sandbox check has run/);
});

await test('stages show where the version stands, server-gated in order (#224 D3)', () => {
  const pending = render(page.StageList, { draft, verification: null, revision: null });
  assert.match(pending, /<ol[^>]*aria-label="Version stages"/);
  assert.match(pending, /aria-current="step"/);
  assert.match(pending, /Sandbox check<\/strong>: Next step/);
  const stopped = render(page.StageList, { draft: { ...draft, blocked: true }, verification: failed, revision: null });
  assert.match(stopped, /Risk review<\/strong>: Stopped/);
  assert.match(stopped, /Sandbox check<\/strong>: Stopped/);
  const revoked = render(page.StageList, { draft, verification: { ...failed, verdict: 'passed' }, revision: {
    draftId: draft.id, integrationId: 'acme-crm', revision: 2, state: 'revoked', manifestDigest: digest,
    approvedAt: 1, activatedAt: 2, revokedAt: 3, revokeReason: 'leaked key' } });
  assert.match(revoked, /Revoked for good/);
});

await test('risk findings name their severity and path; an empty review says so (#224)', () => {
  const markup = render(page.RiskList, { risk: [{ code: 'destructive_tool', severity: 'blocking', path: 'tools[0]', message: 'Deletes records' }] });
  assert.match(markup, /Blocks activation/);
  assert.match(markup, /tools\[0\]/);
  assert.match(render(page.RiskList, { risk: [] }), /The review found nothing/);
});

await test('the import form is labelled, keyboard reachable and never offers free code editing (#224 D2)', () => {
  const en = render(page.ImportPanel, { onImported: () => {} });
  for (const label of ['Integration id', 'Name', 'Endpoints', 'Secret names', 'Tool name', 'Effect']) assert.match(en, new RegExp(label));
  assert.match(en, /<fieldset/);
  assert.match(en, /aria-pressed="true"/);
  assert.match(en, /reaches no network and runs nothing/);
  assert.doesNotMatch(en, /contenteditable/i);
  assert.match(render(page.ImportPanel, { onImported: () => {} }, 'ar'), /Import مسودة جديدة/);
});
