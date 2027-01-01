/**
 * WhatsApp onboarding from the merchant cockpit (docs/salla/04 §4), built on the Embedded Signup
 * flow the single-tenant cockpit already uses (#901).
 *
 * - `GET  /whatsapp`                  whether the signup button can show, the connected number and template states.
 * - `POST /whatsapp/connect`          the popup's code and asset ids: exchange, lookup, webhook subscription and
 *                                     registration, then the sealed token is saved in the merchant's account directory.
 * - `POST /whatsapp/register`         the six-digit PIN for a number that still needs registering.
 * - `POST /whatsapp/templates`        submits the standard Arabic templates the account does not have yet.
 * - `POST /whatsapp/templates/sync`   reads the templates' review status back from Meta.
 *
 * The connection is saved where the merchant's account process reads it (meta-cloud-connection-store),
 * sealed with that directory's vault key, so the host and the account process must share the same
 * vault key settings. No response carries the business token, the code or the PIN.
 */
import type { Context, Hono } from 'hono';
import { isRecord } from '../../mcp/records';
import type { McpSecretBox } from '../../mcp/mcp-secret-box';
import { readBoundedResponseText } from '../../transport/meta-cloud-errors';
import {
  openMetaCloudConnection, readMetaCloudConnection, saveMetaCloudConnection,
} from '../../transport/meta-cloud-connection-store';
import {
  completeEmbeddedSignup, EmbeddedSignupError, registerEmbeddedSignupNumber, type EmbeddedSignupDeps, type EmbeddedSignupInput,
} from '../../transport/meta-embedded-signup';
import {
  publicEmbeddedSignupStatus, resolveEmbeddedSignupConfig, type EmbeddedSignupConfig,
} from '../../transport/meta-embedded-signup-config';
import type { SallaControlStore } from '../db/repository';
import type { SallaTemplateState } from '../db/merchant-repository';
import type { SallaTenantStores } from '../tenant-stores';
import type { MerchantEnv } from './merchant-api';
import { STANDARD_TEMPLATE_NAMES, STANDARD_TEMPLATES } from './standard-templates';

const MAX_BODY_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;

export interface MetaOnboardingDeps {
  store: SallaControlStore;
  tenants: SallaTenantStores;
  env?: Readonly<Record<string, string | undefined>>;
  /** The vault that seals the business token, for one merchant's account directory. */
  secretBox: (tenantDir: string) => McpSecretBox;
  fetch: EmbeddedSignupDeps['fetch'];
  now: () => number;
}

export class MetaTemplateError extends Error {
  constructor(readonly step: 'list' | 'create', message: string) {
    super(message);
    this.name = 'MetaTemplateError';
  }
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

async function graphJson(deps: MetaOnboardingDeps, step: MetaTemplateError['step'], url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await deps.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new MetaTemplateError(step, 'Meta could not be reached');
  }
  const body = await readBoundedResponseText(response, MAX_BODY_BYTES);
  if (!response.ok) throw new MetaTemplateError(step, `Meta answered HTTP ${response.status}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    throw new MetaTemplateError(step, 'Meta returned an unreadable body');
  }
  if (!isRecord(parsed)) throw new MetaTemplateError(step, 'Meta returned an unreadable body');
  return parsed;
}

/** The review status Meta reports for each standard template on this account. */
export async function listStandardTemplates(
  deps: MetaOnboardingDeps, config: EmbeddedSignupConfig, wabaId: string, accessToken: string,
): Promise<SallaTemplateState[]> {
  const url = `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(wabaId)}/message_templates?fields=name,status,language&limit=100`;
  const body = await graphJson(deps, 'list', url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } });
  const rows = Array.isArray(body.data) ? body.data : [];
  return rows.flatMap((row: unknown) => {
    if (!isRecord(row) || typeof row.name !== 'string' || typeof row.status !== 'string') return [];
    return STANDARD_TEMPLATE_NAMES.includes(row.name) ? [{ name: row.name, status: row.status.toUpperCase() }] : [];
  });
}

/** Submits every standard template the account lacks; returns the states after submission. */
export async function provisionStandardTemplates(
  deps: MetaOnboardingDeps, config: EmbeddedSignupConfig, wabaId: string, accessToken: string,
): Promise<SallaTemplateState[]> {
  const existing = await listStandardTemplates(deps, config, wabaId, accessToken);
  const states = [...existing];
  for (const template of STANDARD_TEMPLATES) {
    if (existing.some((state) => state.name === template.name)) continue;
    const url = `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(wabaId)}/message_templates`;
    const created = await graphJson(deps, 'create', url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: template.name, language: template.language, category: template.category, components: template.components }),
    });
    states.push({ name: template.name, status: typeof created.status === 'string' ? created.status.toUpperCase() : 'PENDING' });
  }
  return states;
}

/** The answer for a Meta step that failed; anything else is rethrown. */
function failure(error: unknown) {
  if (error instanceof EmbeddedSignupError) return { status: error.code === 'invalid_input' ? 400 as const : 502 as const, body: { error: error.message, step: error.step } };
  if (error instanceof MetaTemplateError) return { status: 502 as const, body: { error: error.message, step: error.step } };
  throw error;
}

export function registerMetaOnboarding(api: Hono<MerchantEnv>, deps: MetaOnboardingDeps): void {
  const signupDeps: EmbeddedSignupDeps = { fetch: deps.fetch };
  const ready = () => {
    const status = resolveEmbeddedSignupConfig(deps.env);
    return status.state === 'ready' ? status.config : undefined;
  };

  api.get('/whatsapp', (c) => {
    const tenant = c.get('sallaTenant');
    return c.json({
      signup: publicEmbeddedSignupStatus(resolveEmbeddedSignupConfig(deps.env)),
      connection: readMetaCloudConnection(deps.tenants.tenantDataDir(tenant.merchantId)) ?? null,
      templates: deps.store.merchants.templates(tenant.merchantId),
    });
  });

  api.post('/whatsapp/connect', async (c) => {
    const tenant = c.get('sallaTenant');
    const config = ready();
    if (!config) return c.json({ error: 'whatsapp_signup_unavailable' }, 409);
    const body: unknown = await c.req.json().catch(() => undefined);
    if (!isRecord(body)) return c.json({ error: 'Send code, wabaId and phoneNumberId as JSON' }, 400);
    const input: EmbeddedSignupInput = { code: text(body.code) ?? '', wabaId: text(body.wabaId) ?? '', phoneNumberId: text(body.phoneNumberId) ?? '' };
    const pin = text(body.pin);
    if (pin) input.pin = pin;
    try {
      const result = await completeEmbeddedSignup(config, input, signupDeps);
      const { accessToken, ...connection } = result;
      const dir = deps.tenants.tenantDataDir(tenant.merchantId);
      saveMetaCloudConnection(dir, deps.secretBox(dir), { ...connection, connectedAt: deps.now() }, accessToken);
      deps.store.setWhatsappReady(tenant.merchantId, connection.registration !== 'needs_pin', deps.now());
      return c.json({ connection: readMetaCloudConnection(dir) ?? null });
    } catch (error) {
      const { status, body: payload } = failure(error);
      return c.json(payload, status);
    }
  });

  api.post('/whatsapp/register', async (c) => {
    const tenant = c.get('sallaTenant');
    const config = ready();
    if (!config) return c.json({ error: 'whatsapp_signup_unavailable' }, 409);
    const body: unknown = await c.req.json().catch(() => undefined);
    const dir = deps.tenants.tenantDataDir(tenant.merchantId);
    const saved = openMetaCloudConnection(dir, deps.secretBox(dir));
    if (!saved) return c.json({ error: 'not_connected' }, 404);
    if (saved.connection.registration !== 'needs_pin') return c.json({ connection: saved.connection });
    try {
      await registerEmbeddedSignupNumber(config, {
        phoneNumberId: saved.connection.phoneNumberId, pin: isRecord(body) ? text(body.pin) ?? '' : '', accessToken: saved.accessToken,
      }, signupDeps);
      saveMetaCloudConnection(dir, deps.secretBox(dir), { ...saved.connection, registration: 'registered' }, saved.accessToken);
      deps.store.setWhatsappReady(tenant.merchantId, true, deps.now());
      return c.json({ connection: readMetaCloudConnection(dir) ?? null });
    } catch (error) {
      const { status, body: payload } = failure(error);
      return c.json(payload, status);
    }
  });

  const withConnection = (sync: boolean) => async (c: Context<MerchantEnv>) => {
    const tenant = c.get('sallaTenant');
    const config = ready();
    if (!config) return c.json({ error: 'whatsapp_signup_unavailable' }, 409);
    const dir = deps.tenants.tenantDataDir(tenant.merchantId);
    const saved = openMetaCloudConnection(dir, deps.secretBox(dir));
    if (!saved) return c.json({ error: 'not_connected' }, 404);
    try {
      const run = sync ? listStandardTemplates : provisionStandardTemplates;
      const templates = await run(deps, config, saved.connection.wabaId, saved.accessToken);
      deps.store.merchants.saveTemplates(tenant.merchantId, templates, deps.now());
      return c.json({ templates });
    } catch (error) {
      const { status, body: payload } = failure(error);
      return c.json(payload, status);
    }
  };
  api.post('/whatsapp/templates', withConnection(false));
  api.post('/whatsapp/templates/sync', withConnection(true));
}
