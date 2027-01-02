/**
 * #1112 slice 1: what a scoped client token may do on the dashboard REST
 * surface (`/api/*`).
 *
 * The owner token stays the break-glass key and can do everything. A client
 * token (the cockpit on a second phone, a CLI on another machine, an
 * integration) carries a subset of five scopes, and every dashboard route
 * maps to exactly one of them, or to none when a client token may never
 * use it. The map is keyed by the route's first path segment, so a new
 * segment that nobody classified refuses every client token until it is
 * added here (fail closed).
 */

export const CLIENT_TOKEN_SCOPES = ['read', 'drafts', 'send', 'settings', 'admin'] as const;
export type ClientTokenScope = (typeof CLIENT_TOKEN_SCOPES)[number];

/** How the routes under one first path segment are classified. */
type SegmentPolicy =
  /** Inbox data: reads need `read`; any change needs `admin` unless a rule below says otherwise. */
  | 'inbox'
  /** Configuration: reads and changes both need `settings`. */
  | 'settings'
  /** Operator surfaces (databases, integrations, audit, security): `admin` for every method. */
  | 'admin'
  /** Owner-only or separately authenticated (sign-in, portable backups, public pages, v1 keys). */
  | 'never';

const SEGMENTS: Readonly<Record<string, SegmentPolicy>> = {
  account: 'inbox', agenda: 'inbox', agent: 'inbox', ai: 'inbox', assignment: 'inbox', brands: 'inbox', broadcasts: 'inbox',
  calls: 'inbox', chats: 'inbox', claims: 'inbox', contacts: 'inbox', costs: 'inbox', crm: 'inbox',
  decisions: 'inbox', 'decision-envelopes': 'inbox', deliverables: 'inbox', drafts: 'inbox', events: 'inbox', flows: 'inbox',
  flywheel: 'inbox', founder: 'inbox', funnel: 'inbox', groups: 'inbox', health: 'inbox', healthz: 'inbox',
  'history-coverage': 'inbox',
  learning: 'inbox', media: 'inbox', messages: 'inbox', meta: 'inbox', notices: 'inbox', outbound: 'inbox',
  predictive: 'inbox', proactive: 'inbox', readyz: 'inbox', runtime: 'inbox', sales: 'inbox',
  'send-intents': 'inbox', setup: 'inbox', simulate: 'inbox', sla: 'inbox', status: 'inbox',
  'status-posts': 'inbox', 'team-coordinator': 'inbox', verification: 'inbox', workspace: 'inbox',
  persona: 'settings', prompts: 'settings', settings: 'settings',
  accounts: 'admin', audit: 'admin', connect: 'admin', db: 'admin', disconnect: 'admin', diagnostics: 'admin', 'fable-patch': 'admin',
  integrations: 'admin', mcp: 'admin', 'mcp-servers': 'admin', ops: 'admin', security: 'admin',
  'shareable-sources': 'admin', webhooks: 'admin',
  attribution: 'never', auth: 'never', 'client-tokens': 'never', owner: 'never', public: 'never', v1: 'never',
  // Salla SaaS host (docs/salla): Salla webhooks by signature, merchants by their own session; never a client token.
  salla: 'never',
};

/** Changes to a conversation that put something in front of a customer. */
const CHAT_SENDS = new Set([
  'messages', 'media', 'voice', 'stickers', 'location', 'poll', 'reaction', 'interactive', 'live-location',
]);

const READ_METHODS = new Set(['GET', 'HEAD']);

function segmentsOf(path: string): string[] | null {
  const bare = path.split(/[?#]/, 1)[0] ?? '';
  if (!bare.startsWith('/api/')) return null;
  const parts = bare.slice('/api/'.length).split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return parts.length > 0 ? parts : null;
}

/** A change that one of the narrower write scopes covers, before falling back to `admin`. */
function writeScope(method: string, parts: readonly string[]): ClientTokenScope {
  if (method !== 'POST') return 'admin';
  const [segment, second, action, fourth, fifth] = parts;
  if (segment === 'drafts' && parts.length === 3 && (action === 'approve' || action === 'reject')) return 'drafts';
  if (segment === 'chats' && action !== undefined && CHAT_SENDS.has(action)) {
    if (parts.length === 3) return 'send';
    if (action === 'live-location' && parts.length === 4) return 'send';
    if (action === 'messages' && fourth !== undefined && fifth === 'media' && parts.length === 5) return 'send';
  }
  if (segment === 'media' && second === 'outbox' && parts.length === 2) return 'send';
  if (segment === 'send-intents' && parts.length === 3 && (action === 'retry' || action === 'cancel')) return 'send';
  return 'admin';
}

/** Whether a first path segment under `/api/` has an explicit client-token decision. */
export function clientTokenSegmentClassified(segment: string): boolean {
  return Object.hasOwn(SEGMENTS, segment);
}

/**
 * The scope a client token needs for one dashboard request, or `null` when no
 * client token may make it: an owner-only or separately authenticated route,
 * a path outside `/api/`, or a first segment that has not been classified.
 */
export function clientTokenScopeFor(method: string, path: string): ClientTokenScope | null {
  const parts = segmentsOf(path);
  if (!parts) return null;
  const policy = Object.hasOwn(SEGMENTS, parts[0] ?? '') ? SEGMENTS[parts[0] ?? ''] : undefined;
  if (policy === undefined || policy === 'never') return null;
  if (policy === 'admin') return 'admin';
  if (policy === 'settings') return 'settings';
  const verb = method.toUpperCase();
  return READ_METHODS.has(verb) ? 'read' : writeScope(verb, parts);
}

/** `admin` covers every scope; the others cover only themselves. */
export function clientTokenAllows(granted: readonly string[], required: ClientTokenScope): boolean {
  return granted.includes('admin') || granted.includes(required);
}

export function isClientTokenScope(value: unknown): value is ClientTokenScope {
  return typeof value === 'string' && (CLIENT_TOKEN_SCOPES as readonly string[]).includes(value);
}

/** Validates a requested scope list: unknown names refuse the whole list, duplicates collapse. */
export function normalizeClientTokenScopes(input: unknown): ClientTokenScope[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const out: ClientTokenScope[] = [];
  for (const item of input) {
    if (!isClientTokenScope(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}
