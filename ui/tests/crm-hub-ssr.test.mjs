import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: 'custom' });
after(() => vite.close());
const { LocaleProvider } = await vite.ssrLoadModule('/src/i18n.tsx');
const crm = await vite.ssrLoadModule('/src/components/CrmHubPage.tsx');
const crmHelpers = await vite.ssrLoadModule('/src/components/crm-helpers.ts');
const render = initial => renderToStaticMarkup(createElement(LocaleProvider, { initial }, createElement(crm.CrmHubPage, { onClose: () => {} })));
void test('initial CRM exposes named filters, linked tab panel and loading rather than false empty state', () => {
  const html = render('en');
  assert.match(html, /class="crm-page/);
  assert.match(html, /aria-controls=/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /Search contacts/);
  assert.match(html, /Loading contacts/);
  assert.doesNotMatch(html, /No matching contacts/);
  assert.doesNotMatch(html, /201001234567/);
});
void test('#502: the label sync tab is offered in both locales', () => {
  const english = render('en');
  const arabic = render('ar');
  assert.match(english, /Label sync/);
  assert.match(arabic, /مزامنة الملصقات/);
});

void test('automation action rejects unknown stages and blank values rather than changing a contact to lead', () => {
  assert.equal(typeof crmHelpers.buildAutomationAction, 'function');
  assert.equal(crmHelpers.buildAutomationAction('set_stage', 'typo'), null);
  assert.equal(crmHelpers.buildAutomationAction('add_tag', '  '), null);
  assert.deepEqual(crmHelpers.buildAutomationAction('set_stage', 'vip'), {type:'set_stage',stage:'vip'});
  assert.deepEqual(crmHelpers.buildAutomationAction('send_text', ' Hello '), {type:'send_text',text:'Hello'});
});

void test('#582 contact group activity stays collapsed until a contact row is expanded', () => {
  const html = render('en');
  assert.doesNotMatch(html, /crm-activity/);
  assert.doesNotMatch(html, /Last interaction:/);
});

const { IdentityReviewPanel } = await vite.ssrLoadModule('/src/components/IdentityReviewPanel.tsx');

void test('possible duplicates are collapsed by default and opening the view is explicitly read-only', () => {
  const english = render('en');
  const arabic = render('ar');
  assert.match(english, /aria-expanded="false"[^>]*>Review possible duplicates/);
  assert.match(arabic, /مراجعة جهات الاتصال المحتمل تكرارها/);
  assert.doesNotMatch(english, /id="crm-identity-review"/);
  const panel = renderToStaticMarkup(createElement(LocaleProvider, { initial: 'en' }, createElement(IdentityReviewPanel, { id: 'test-review' })));
  assert.match(panel, /not proof that they are the same person/);
  assert.match(panel, /<output[^>]*>Loading candidates/);
  assert.doesNotMatch(panel, /<button[^>]*>Merge|<form/);
});
