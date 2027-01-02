/**
 * The cockpit's client for `/api/salla/merchant/*`. Requests go to the same origin with the session
 * cookie and carry no merchant, brand or account id: the server takes the store from the session.
 */

export const MERCHANT_API = '/api/salla/merchant';

export interface Quota { limitMicroUsd: number; spentMicroUsd: number; remainingPercent: number; exhausted: boolean; resetsAtMs: number }
export interface TemplateState { name: string; status: string }
export interface Overview {
  store: { name: string; domain: string | null; currency: string };
  plan: { tier: string; label: string; monthlyChats: number | null; features: Record<string, boolean> };
  subscriptionStatus: string;
  onboarding: {
    catalog: { state: string; lastSyncedAtMs: number | null; skuCount: number; refreshAvailableAtMs: number | null };
    whatsapp: { ready: boolean; templates: TemplateState[] };
    replyMode: 'copilot' | 'autopilot';
  };
  quota: Quota | null;
  quotaExhausted: boolean;
}
export interface Stats { windowDays: number; currency: string; recoveredCartsCount: number; recoveredRevenueCents: number; codConfirmed: number; codCancelled: number }
export interface AutomationSettings { cartRecoveryEnabled: boolean; cartDelayMinutes: number; cartMinTotalCents: number; codConfirmationEnabled: boolean }
export interface Automations { settings: AutomationSettings; allowed: { cartRecovery: boolean; codConfirmation: boolean } }
export interface Persona {
  profile: {
    replyMode: 'copilot' | 'autopilot'; dialect: 'saudi' | 'fusha' | 'gulf'; voiceReplies: boolean;
    policies: { returns: string; shipping: string; branches: string }; lastManualSyncMs: number | null;
  };
  allowed: { autopilot: boolean; voiceReplies: boolean };
}
export interface InboxDraft { id: string; chatId: string; customerPhone: string | null; customerMessage: string; proposedReply: string; createdAtMs: number }
export interface InboxChat { chatId: string; name: string; customerPhone: string | null; lastMessage: string | null; lastMessageAtMs: number | null; mode: string }
export type InboxFilter = 'drafts' | 'human' | 'all';
export interface Inbox { filter: InboxFilter; drafts: InboxDraft[]; chats: InboxChat[] }
export interface DraftDetail {
  draft: InboxDraft;
  orders: Array<{ referenceId: string; state: string; totalCents: number; currency: string; cod: boolean }>;
  cart: { totalCents: number; currency: string; itemsSummary: string; checkoutUrl: string } | null;
}
export interface WhatsappState {
  signup: { state: 'off' | 'incomplete' | 'ready'; appId?: string; configId?: string; graphVersion?: string };
  connection: { wabaId: string; phoneNumberId: string; displayPhoneNumber?: string; registration: string } | null;
  templates: TemplateState[];
}

export class MerchantApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = 'MerchantApiError';
    this.status = status;
    this.code = code;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** A response check: the fields the server always sends for this call are present. */
type Shape<T> = (value: Record<string, unknown>) => value is Record<string, unknown> & T;
function shape<T>(...keys: string[]): Shape<T> {
  return (value): value is Record<string, unknown> & T => keys.every((key) => key in value);
}

async function call<T>(path: string, check: Shape<T>, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`${MERCHANT_API}${path}`, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: init.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new MerchantApiError(response.status, isObject(json) && typeof json.error === 'string' ? json.error : 'request_failed');
  if (!isObject(json) || !check(json)) throw new MerchantApiError(response.status, 'invalid_response');
  return json;
}

export const merchantApi = {
  overview: () => call('/overview', shape<Overview>('store', 'plan', 'onboarding', 'quotaExhausted')),
  stats: () => call('/stats', shape<Stats>('recoveredCartsCount', 'recoveredRevenueCents', 'codConfirmed')),
  automations: () => call('/automations', shape<Automations>('settings', 'allowed')),
  saveAutomations: (change: Partial<AutomationSettings>) =>
    call('/automations', shape<{ settings: AutomationSettings }>('settings'), { method: 'PUT', body: change }),
  refreshCatalog: () => call('/catalog/refresh', shape<{ queued: boolean }>('queued'), { method: 'POST' }),
  persona: () => call('/persona', shape<Persona>('profile', 'allowed')),
  savePersona: (change: Partial<Omit<Persona['profile'], 'lastManualSyncMs'>>) =>
    call('/persona', shape<{ profile: Persona['profile'] }>('profile'), { method: 'PUT', body: change }),
  inbox: (filter: InboxFilter) => call(`/inbox?filter=${filter}`, shape<Inbox>('filter', 'drafts', 'chats')),
  draft: (id: string) => call(`/inbox/drafts/${encodeURIComponent(id)}`, shape<DraftDetail>('draft', 'orders')),
  whatsapp: () => call('/whatsapp', shape<WhatsappState>('signup', 'connection', 'templates')),
  connectWhatsapp: (input: { code: string; wabaId: string; phoneNumberId: string }) =>
    call('/whatsapp/connect', shape<{ connection: WhatsappState['connection'] }>('connection'), { method: 'POST', body: input }),
  provisionTemplates: () => call('/whatsapp/templates', shape<{ templates: TemplateState[] }>('templates'), { method: 'POST' }),
  logout: () => call('/logout', shape<{ ok: boolean }>('ok'), { method: 'POST' }),
};
