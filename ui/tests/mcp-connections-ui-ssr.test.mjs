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
const integrationsMod = await vite.ssrLoadModule('/src/components/IntegrationsPage.tsx');
const dialogMod = await vite.ssrLoadModule('/src/components/McpConnectorDialog.tsx');

function render(Component, props, language = 'en') {
  return renderToStaticMarkup(createElement(LocaleProvider, { initial: language }, createElement(Component, props)));
}

await test('IntegrationsPage renders MCP Connections tab by default in EN and AR', () => {
  const en = render(integrationsMod.IntegrationsPage, { onClose: () => {} }, 'en');
  assert.match(en, /<h1[^>]*>Integrations<\/h1>/);
  assert.match(en, /MCP Connections/);
  assert.match(en, /HTTP Manifests/);

  const ar = render(integrationsMod.IntegrationsPage, {}, 'ar');
  assert.match(ar, /الـ Integrations/);
  assert.match(ar, /اتصالات MCP والأدوات/);
});

await test('McpConnectorDialog renders ToolDialog modal with commerce presets', () => {
  const presets = [
    {
      id: 'zapier',
      nameAr: 'Zapier MCP',
      nameEn: 'Zapier MCP',
      descriptionAr: 'زابير',
      descriptionEn: 'Zapier MCP',
      category: 'crm',
      defaultTransport: 'streamable-http',
      supportedTransports: ['streamable-http'],
      defaultAuthMode: 'oauth2',
      supportedAuthModes: ['oauth2', 'bearer'],
      defaultUrl: 'https://mcp.zapier.com/api/v1/connect',
      supportsOAuth: true,
      fields: [],
    },
    {
      id: 'n8n',
      nameAr: 'n8n MCP',
      nameEn: 'n8n MCP',
      descriptionAr: 'ان 8 ان',
      descriptionEn: 'n8n MCP',
      category: 'crm',
      defaultTransport: 'streamable-http',
      supportedTransports: ['streamable-http', 'sse'],
      defaultAuthMode: 'headers',
      supportedAuthModes: ['headers', 'bearer'],
      supportsOAuth: false,
      fields: [],
    },
    {
      id: 'salla',
      nameAr: 'سلة (Salla KSA)',
      nameEn: 'Salla KSA',
      descriptionAr: 'متجر سلة',
      descriptionEn: 'Salla store',
      category: 'ecommerce',
      defaultTransport: 'builtin',
      supportedTransports: ['builtin'],
      defaultAuthMode: 'bearer',
      supportedAuthModes: ['bearer'],
      supportsOAuth: false,
      fields: [],
    },
    {
      id: 'notion',
      nameAr: 'Notion',
      nameEn: 'Notion',
      descriptionAr: 'نوشن',
      descriptionEn: 'Notion MCP',
      category: 'productivity',
      defaultTransport: 'streamable-http',
      supportedTransports: ['streamable-http'],
      defaultAuthMode: 'oauth2',
      supportedAuthModes: ['oauth2'],
      supportsOAuth: true,
      fields: [],
    },
  ];
  const html = render(dialogMod.McpConnectorDialog, {
    presets,
    onClose: () => {},
    onSaved: () => {},
  }, 'en');
  assert.match(html, /<dialog\b/);
  assert.match(html, /Zapier MCP/);
  assert.match(html, /n8n MCP/);
  assert.match(html, /Salla KSA/);
  assert.match(html, /Notion/);
  assert.match(html, /Paste mcpServers JSON/);
  assert.match(html, /Approval policy/);
  assert.doesNotMatch(html, /IBM Plex/i);
});
