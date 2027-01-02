/**
 * Curated catalog of external MCP servers and built-in commerce/app connectors
 * supported out of the box for the app owner.
 */
import { COMMERCE_CONNECTOR_PRESETS } from './connector-catalog-commerce';
import type { McpAuthMode, McpToolPolicyOverride, McpTransportType } from './mcp-client-types';

export type ConnectorCategory = 'ecommerce' | 'productivity' | 'crm' | 'developer' | 'custom';

export interface ConnectorFieldSpec {
  key: string;
  labelAr: string;
  labelEn: string;
  placeholder?: string;
  kind: 'text' | 'url' | 'password' | 'select';
  required?: boolean;
  secret?: boolean;
  target: 'url' | 'command' | 'args' | 'bearerToken' | 'header' | 'env' | 'connectorConfig';
  headerName?: string;
  options?: Array<{ value: string; labelAr: string; labelEn: string }>;
  helpAr?: string;
  helpEn?: string;
}

export interface McpConnectorPreset {
  id: string;
  nameAr: string;
  nameEn: string;
  descriptionAr: string;
  descriptionEn: string;
  category: ConnectorCategory;
  defaultTransport: McpTransportType;
  supportedTransports: McpTransportType[];
  defaultAuthMode: McpAuthMode;
  supportedAuthModes: McpAuthMode[];
  defaultUrl?: string;
  urlTemplate?: string;
  docsUrl?: string;
  supportsOAuth: boolean;
  defaultToolPolicies?: Record<string, McpToolPolicyOverride>;
  fields: ConnectorFieldSpec[];
}

export const MCP_CONNECTOR_PRESETS: readonly McpConnectorPreset[] = [
  {
    id: 'zapier',
    nameAr: 'Zapier MCP (سلة، زد، Shopify، Notion، WooCommerce)',
    nameEn: 'Zapier MCP',
    descriptionAr: 'اربط أكثر من 10,000 تطبيق (سلة، زد، Shopify، WooCommerce، Notion وغيرها) عبر OAuth 2.0 PKCE أو Connection Token.',
    descriptionEn: 'Connect 10,000+ apps (including Salla, Zid, Shopify, WooCommerce, and Notion) via OAuth 2.0 PKCE or Connection Token.',
    category: 'crm',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'oauth2',
    supportedAuthModes: ['oauth2', 'bearer', 'headers'],
    defaultUrl: 'https://mcp.zapier.com/api/v1/connect',
    docsUrl: 'https://zapier.com/AGENTS.md',
    supportsOAuth: true,
    fields: [
      {
        key: 'url',
        labelAr: 'رابط Zapier MCP (Streamable HTTP)',
        labelEn: 'Zapier MCP Server URL',
        placeholder: 'https://mcp.zapier.com/api/v1/connect',
        kind: 'url',
        required: true,
        target: 'url',
      },
      {
        key: 'bearerToken',
        labelAr: 'Zapier Connection Token (اختياري مع OAuth)',
        labelEn: 'Zapier Connection Token (optional with OAuth)',
        placeholder: 'sk-zp-...',
        kind: 'password',
        secret: true,
        target: 'bearerToken',
      },
    ],
  },
  {
    id: 'n8n',
    nameAr: 'n8n MCP (استضافة ذاتية)',
    nameEn: 'n8n MCP',
    descriptionAr: 'اربط مسارات عمل n8n عبر MCP Server Trigger مع Header Auth أو Bearer Token.',
    descriptionEn: 'Self-hosted preset connecting to an n8n MCP Server Trigger URL with Header Auth or Bearer Token.',
    category: 'crm',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'headers',
    supportedAuthModes: ['headers', 'bearer', 'none'],
    docsUrl: 'https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger/',
    supportsOAuth: false,
    fields: [
      {
        key: 'url',
        labelAr: 'رابط n8n MCP Trigger',
        labelEn: 'n8n MCP Server Trigger URL',
        placeholder: 'https://n8n.yourdomain.com/mcp/...',
        kind: 'url',
        required: true,
        target: 'url',
      },
      {
        key: 'authorization',
        labelAr: 'Authorization / API Key Header',
        labelEn: 'Authorization / API Key Header',
        placeholder: 'Bearer ...',
        kind: 'password',
        secret: true,
        target: 'header',
        headerName: 'Authorization',
      },
    ],
  },
  {
    id: 'make',
    nameAr: 'Make MCP',
    nameEn: 'Make MCP',
    descriptionAr: 'اربط سيناريوهات Make.com الخارجية عبر Streamable HTTP MCP.',
    descriptionEn: 'Connect external Make.com scenarios over Streamable HTTP MCP.',
    category: 'crm',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'bearer',
    supportedAuthModes: ['bearer', 'headers'],
    docsUrl: 'https://www.make.com/en/help/ai/mcp',
    supportsOAuth: false,
    fields: [
      {
        key: 'url',
        labelAr: 'رابط Make MCP',
        labelEn: 'Make MCP URL',
        placeholder: 'https://eu1.make.com/mcp/...',
        kind: 'url',
        required: true,
        target: 'url',
      },
      {
        key: 'bearerToken',
        labelAr: 'Make API Token',
        labelEn: 'Make API Token',
        placeholder: 'mk_...',
        kind: 'password',
        secret: true,
        target: 'bearerToken',
      },
    ],
  },
  {
    id: 'notion',
    nameAr: 'Notion (نوشن)',
    nameEn: 'Notion',
    descriptionAr: 'اربط صفحات وقواعد بيانات Notion للاسترجاع والبحث داخل محادثات واتساب.',
    descriptionEn: 'Connect Notion pages and databases for live retrieval and search in WhatsApp chats.',
    category: 'productivity',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'oauth2',
    supportedAuthModes: ['oauth2', 'bearer', 'headers'],
    defaultUrl: 'https://mcp.notion.com/mcp',
    docsUrl: 'https://developers.notion.com/docs/mcp',
    supportsOAuth: true,
    fields: [
      {
        key: 'url',
        labelAr: 'رابط MCP',
        labelEn: 'MCP URL',
        placeholder: 'https://mcp.notion.com/mcp',
        kind: 'url',
        required: true,
        target: 'url',
      },
      {
        key: 'bearerToken',
        labelAr: 'Integration Token (اختياري مع OAuth)',
        labelEn: 'Integration Token (optional with OAuth)',
        placeholder: 'ntn_...',
        kind: 'password',
        secret: true,
        target: 'bearerToken',
      },
    ],
  },
  ...COMMERCE_CONNECTOR_PRESETS,
  {
    id: 'salla-partners',
    nameAr: 'Salla Partners MCP (بوابة شركاء سلة — OAuth 2.1)',
    nameEn: 'Salla Partners MCP (OAuth 2.1)',
    descriptionAr: 'اربط بوابة شركاء سلة (إدارة التطبيقات والأحداث والـ Snippets والصلاحيات والشحن والإعدادات) عبر OAuth 2.1 PKCE. يكمّل موصّل متجر سلة المدمج (Merchant API) ولا يستبدله — جميع أدوات البوابة مستبعدة من محادثات العملاء.',
    descriptionEn: 'Connect to the Salla Partners Portal (manage Salla apps, events, snippets, scopes, shipping, and settings) via OAuth 2.1 PKCE. Complements the built-in Salla Store (Merchant API) connector — all portal tools are excluded from customer WhatsApp turns.',
    category: 'developer',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'oauth2',
    supportedAuthModes: ['oauth2'],
    defaultUrl: 'https://partners.mcp.salla.dev',
    docsUrl: 'https://docs.salla.dev/ai-agent-kit/mcp',
    supportsOAuth: true,
    defaultToolPolicies: {
      salla_reference: { risk: 'readOnly', requiresHumanApproval: false, customerLaneScope: 'excluded' },
      salla_apps: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_events: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_snippets: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_settings: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_shipping: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_scopes: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_onboarding_steps: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_embedded_pages: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      salla_upload: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
    },
    fields: [
      {
        key: 'url',
        labelAr: 'رابط Salla Partners MCP (Streamable HTTP)',
        labelEn: 'Salla Partners MCP Server URL (Streamable HTTP)',
        placeholder: 'https://partners.mcp.salla.dev',
        kind: 'url',
        required: true,
        target: 'url',
        helpAr: 'يستخدم OAuth 2.1 PKCE مع تجديد/إعادة مصادقة الجلسة تقريبًا كل 14 يومًا. تأكد من ضبط PUBLIC_BASE_URL لاستقبال callback في السحابة.',
        helpEn: 'Uses OAuth 2.1 PKCE (session refresh/re-auth roughly every 14 days). Configure PUBLIC_BASE_URL for cloud OAuth callbacks.',
      },
    ],
  },
  {
    id: 'composio',
    nameAr: 'Composio (مئات التطبيقات)',
    nameEn: 'Composio',
    descriptionAr: 'بوابة موحدة لربط Gmail و Google Calendar و Slack و HubSpot و Salesforce عبر MCP.',
    descriptionEn: 'Unified MCP gateway for Gmail, Google Calendar, Slack, HubSpot, Salesforce, and more.',
    category: 'crm',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'headers',
    supportedAuthModes: ['headers', 'bearer', 'oauth2'],
    docsUrl: 'https://docs.composio.dev/',
    supportsOAuth: true,
    defaultToolPolicies: {
      GOOGLECALENDAR_FIND_EVENT: { risk: 'readOnly', customerLaneScope: 'excluded' },
      GMAIL_FETCH_EMAILS: { risk: 'readOnly', customerLaneScope: 'excluded' },
      SLACK_LIST_CHANNELS: { risk: 'readOnly', customerLaneScope: 'excluded' },
      NOTION_SEARCH_NOTION_PAGE: { risk: 'readOnly', customerLaneScope: 'excluded' },
      LINEAR_LIST_ISSUES: { risk: 'readOnly', customerLaneScope: 'excluded' },
      GMAIL_SEND_EMAIL: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      SLACK_SEND_MESSAGE: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      GOOGLECALENDAR_CREATE_EVENT: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      NOTION_CREATE_PAGE: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
      LINEAR_CREATE_ISSUE: { risk: 'mutating', requiresHumanApproval: true, customerLaneScope: 'excluded' },
    },
    fields: [
      { key: 'url', labelAr: 'رابط Composio MCP', labelEn: 'Composio MCP URL', placeholder: 'https://mcp.composio.dev/...', kind: 'url', required: true, target: 'url' },
      { key: 'x-api-key', labelAr: 'API Key', labelEn: 'API Key', placeholder: 'ak_...', kind: 'password', secret: true, target: 'header', headerName: 'x-api-key' },
    ],
  },
  {
    id: 'linear',
    nameAr: 'Linear (لينير)',
    nameEn: 'Linear',
    descriptionAr: 'تابع المهام والتذاكر والمشاريع عبر Linear Remote MCP.',
    descriptionEn: 'Access issues, projects, and cycles via Linear Remote MCP.',
    category: 'productivity',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'oauth2',
    supportedAuthModes: ['oauth2', 'bearer'],
    defaultUrl: 'https://mcp.linear.app/mcp',
    docsUrl: 'https://linear.app/docs/mcp',
    supportsOAuth: true,
    fields: [
      { key: 'url', labelAr: 'رابط MCP', labelEn: 'MCP URL', placeholder: 'https://mcp.linear.app/mcp', kind: 'url', required: true, target: 'url' },
      { key: 'bearerToken', labelAr: 'Personal API Key (اختياري مع OAuth)', labelEn: 'Personal API Key (optional with OAuth)', placeholder: 'lin_api_...', kind: 'password', secret: true, target: 'bearerToken' },
    ],
  },
  {
    id: 'github',
    nameAr: 'GitHub',
    nameEn: 'GitHub',
    descriptionAr: 'الوصول إلى المستودعات و الـ Issues و الـ Pull Requests عبر GitHub MCP.',
    descriptionEn: 'Access repositories, issues, and pull requests via GitHub MCP.',
    category: 'developer',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'bearer',
    supportedAuthModes: ['bearer', 'oauth2'],
    defaultUrl: 'https://api.githubcopilot.com/mcp/',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-the-github-mcp-server',
    supportsOAuth: true,
    fields: [
      { key: 'url', labelAr: 'رابط MCP', labelEn: 'MCP URL', placeholder: 'https://api.githubcopilot.com/mcp/', kind: 'url', required: true, target: 'url' },
      { key: 'bearerToken', labelAr: 'GitHub Token', labelEn: 'GitHub Token', placeholder: 'ghp_...', kind: 'password', secret: true, target: 'bearerToken' },
    ],
  },
  {
    id: 'custom-http',
    nameAr: 'سيرفر MCP مخصص (Remote)',
    nameEn: 'Custom Remote MCP',
    descriptionAr: 'أي سيرفر MCP خارجي يدعم Streamable HTTP أو SSE مع Bearer أو Headers أو OAuth 2.1.',
    descriptionEn: 'Any external MCP server supporting Streamable HTTP or SSE with Bearer, headers, or OAuth 2.1.',
    category: 'custom',
    defaultTransport: 'streamable-http',
    supportedTransports: ['streamable-http', 'sse'],
    defaultAuthMode: 'bearer',
    supportedAuthModes: ['none', 'bearer', 'headers', 'oauth2'],
    supportsOAuth: true,
    fields: [
      { key: 'url', labelAr: 'رابط السيرفر', labelEn: 'Server URL', placeholder: 'https://mcp.example.com/mcp', kind: 'url', required: true, target: 'url' },
      { key: 'bearerToken', labelAr: 'Bearer Token (اختياري)', labelEn: 'Bearer Token (optional)', kind: 'password', secret: true, target: 'bearerToken' },
    ],
  },
  {
    id: 'custom-stdio',
    nameAr: 'سيرفر MCP محلي (stdio)',
    nameEn: 'Local Command MCP (stdio)',
    descriptionAr: 'شغّل سيرفر MCP محلي عبر أمر مع بيئة معزولة ومقيدة (Safe Env Allowlist).',
    descriptionEn: 'Run a local MCP server command with an isolated environment allowlist.',
    category: 'custom',
    defaultTransport: 'stdio',
    supportedTransports: ['stdio'],
    defaultAuthMode: 'none',
    supportedAuthModes: ['none'],
    supportsOAuth: false,
    fields: [
      { key: 'command', labelAr: 'الأمر (Command)', labelEn: 'Command', placeholder: 'bunx', kind: 'text', required: true, target: 'command' },
      { key: 'args', labelAr: 'المعاملات (Args)', labelEn: 'Arguments', placeholder: '-y @modelcontextprotocol/server-filesystem ./data/shared', kind: 'text', target: 'args' },
    ],
  },
];

export function findConnectorPreset(presetId?: string): McpConnectorPreset | undefined {
  if (!presetId) return undefined;
  return MCP_CONNECTOR_PRESETS.find((preset) => preset.id === presetId);
}
