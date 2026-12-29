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
const { EventWebhooksPanel } = await vite.ssrLoadModule('/src/components/EventWebhooksPanel.tsx');
const { IntegrationsPage } = await vite.ssrLoadModule('/src/components/IntegrationsPage.tsx');

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

const samplePresets = [
  { id: 'salla', nameAr: 'سلة (Salla)', nameEn: 'Salla', descriptionAr: 'تأكيد الطلبات', descriptionEn: 'Order confirmations', signatureHeader: 'x-salla-signature', samplePayload: {} },
  { id: 'zid', nameAr: 'زد (Zid)', nameEn: 'Zid', descriptionAr: 'طلبات زد', descriptionEn: 'Zid orders', signatureHeader: 'x-zid-signature', samplePayload: {} },
  { id: 'shopify', nameAr: 'شوبيفاي (Shopify)', nameEn: 'Shopify', descriptionAr: 'طلبات شوبيفاي', descriptionEn: 'Shopify orders', signatureHeader: 'x-shopify-hmac-sha256', samplePayload: {} },
  { id: 'woocommerce', nameAr: 'ووكومرس (WooCommerce)', nameEn: 'WooCommerce', descriptionAr: 'طلبات ووكومرس', descriptionEn: 'Woo orders', signatureHeader: 'x-wc-webhook-signature', samplePayload: {} },
  { id: 'generic', nameAr: 'Zapier / n8n / Make', nameEn: 'Zapier / n8n / Make', descriptionAr: 'ويب هوك مرن', descriptionEn: 'Generic webhook', signatureHeader: 'x-webhook-signature', samplePayload: {} },
];

const sampleEndpoint = {
  id: 'ep-1',
  name: 'Salla Store Orders',
  sourceType: 'salla',
  maskedSecretToken: '••••••••',
  tokenSuffix: 'abc123',
  hasHmacSecret: true,
  maskedHmacSecret: '••••••••',
  eventRules: {},
  enabled: true,
  createdAt: 1000,
  updatedAt: 1000,
};

const sampleJob = {
  id: 'job-1',
  endpointId: 'ep-1',
  idempotencyKey: 'salla:order.created:1042',
  phoneE164: '966551234567',
  eventType: 'order.created',
  normalizedPayload: { referenceNumber: '#1042' },
  renderedMessage: 'Confirm order #1042',
  scheduledAt: 1000,
  status: 'sent',
  attempts: 1,
  lastError: null,
  createdAt: 1000,
  sentAt: 1200,
};

await test('EventWebhooksPanel renders presets, masked endpoints, queue table, and no IBM Plex font', () => {
  const en = render(EventWebhooksPanel, {
    initialPresets: samplePresets,
    initialEndpoints: [sampleEndpoint],
    initialJobs: [sampleJob],
    initialStats: { pending: 0, processing: 0, sent: 1, cancelled: 0, failed: 0, total: 1 },
  }, 'en');
  assert.match(en, /Salla/);
  assert.match(en, /Zid/);
  assert.match(en, /Shopify/);
  assert.match(en, /WooCommerce/);
  assert.match(en, /Zapier \/ n8n \/ Make/);
  assert.match(en, /••••••••abc123/);
  assert.match(en, /Send Test Order/);
  assert.match(en, /salla:order\.created:1042/);
  assert.doesNotMatch(en, /IBM Plex/i);

  const ar = render(EventWebhooksPanel, {
    initialPresets: samplePresets,
    initialEndpoints: [sampleEndpoint],
    initialJobs: [sampleJob],
    initialStats: { pending: 0, processing: 0, sent: 1, cancelled: 0, failed: 0, total: 1 },
  }, 'ar');
  assert.match(ar, /سلة \(Salla\)/);
  assert.match(ar, /إرسال طلب تجريبي/);
  assert.doesNotMatch(ar, /IBM Plex/i);
});

await test('IntegrationsPage exposes Event Webhooks tab in EN and AR', () => {
  const en = render(IntegrationsPage, {}, 'en');
  assert.match(en, /Event Webhooks/);
  const ar = render(IntegrationsPage, {}, 'ar');
  assert.match(ar, /ويب هوك الأحداث/);
});
