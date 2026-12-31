/**
 * #901 part 2: the dashboard side of Meta Embedded Signup. Off unless META_EMBEDDED_SIGNUP_ENABLED
 * is on and the app IDs are set, owner-only, and never returns the business token.
 *
 * - `GET  /api/meta/embedded-signup`          whether the button can show, the public IDs the popup
 *   needs, and the number connected so far (if any).
 * - `POST /api/meta/embedded-signup`          the code and asset IDs the popup reported; runs the
 *   exchange, lookup, subscription and registration, then saves the sealed token.
 * - `POST /api/meta/embedded-signup/register` the six-digit PIN, for a saved number that still
 *   needs registering.
 *
 * The runtime starts Meta Cloud from the saved connection (src/transport/meta-cloud-config.ts), and
 * the cockpit opens Meta's popup from ui/src/components/MetaEmbeddedSignupPanel.tsx.
 */
import type { Context, Hono } from 'hono';
import { resolveMcpSecretBox, type McpSecretBox } from '../mcp/mcp-secret-box';
import { isRecord } from '../mcp/records';
import {
  publicEmbeddedSignupStatus, resolveEmbeddedSignupConfig, type EmbeddedSignupConfig,
} from '../transport/meta-embedded-signup-config';
import {
  completeEmbeddedSignup, EmbeddedSignupError, registerEmbeddedSignupNumber, type EmbeddedSignupDeps,
} from '../transport/meta-embedded-signup';
import {
  openMetaCloudConnection, readMetaCloudConnection, saveMetaCloudConnection,
} from '../transport/meta-cloud-connection-store';

export const EMBEDDED_SIGNUP_PATH = '/api/meta/embedded-signup';

export interface MetaEmbeddedSignupRouteDeps {
  dataDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Resolved on first use, so a read-only status call never creates a vault key. */
  secretBox: () => McpSecretBox;
  fetch?: EmbeddedSignupDeps['fetch'];
  now?: () => number;
}

const optionalString = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function errorResponse(c: Context, error: unknown) {
  if (!(error instanceof EmbeddedSignupError)) throw error;
  const status = error.code === 'invalid_input' ? 400 : 502;
  return c.json({
    error: error.message, step: error.step, code: error.code,
    ...(error.metaError ? { meta: { summary: error.metaError.summary, nextAction: error.metaError.nextAction } } : {}),
  }, status);
}

export function registerMetaEmbeddedSignupRoutes(
  app: Hono,
  deps: MetaEmbeddedSignupRouteDeps,
  context: { isVerifiedDashboardOwner: (c: Context) => boolean },
): void {
  const signupDeps: EmbeddedSignupDeps = { fetch: deps.fetch ?? ((input, init) => fetch(input, init)) };
  const now = deps.now ?? Date.now;
  /** The ready config, or a response that says why the flow cannot run. */
  const guard = (c: Context): EmbeddedSignupConfig | Response => {
    c.header('Cache-Control', 'private, no-store');
    if (!context.isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 401);
    const status = resolveEmbeddedSignupConfig(deps.env);
    if (status.state !== 'ready') return c.json({ error: 'Embedded Signup is not set up', ...publicEmbeddedSignupStatus(status) }, 409);
    return status.config;
  };

  app.get(EMBEDDED_SIGNUP_PATH, (c) => {
    c.header('Cache-Control', 'private, no-store');
    if (!context.isVerifiedDashboardOwner(c)) return c.json({ error: 'Owner authentication required' }, 401);
    return c.json({
      ...publicEmbeddedSignupStatus(resolveEmbeddedSignupConfig(deps.env)),
      connection: readMetaCloudConnection(deps.dataDir) ?? null,
    });
  });

  app.post(EMBEDDED_SIGNUP_PATH, async (c) => {
    const config = guard(c);
    if (config instanceof Response) return config;
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: 'Send code, wabaId and phoneNumberId as JSON' }, 400);
    const pin = optionalString(body.pin);
    try {
      const result = await completeEmbeddedSignup(config, {
        code: optionalString(body.code) ?? '',
        wabaId: optionalString(body.wabaId) ?? '',
        phoneNumberId: optionalString(body.phoneNumberId) ?? '',
        ...(pin ? { pin } : {}),
      }, signupDeps);
      const { accessToken, ...connection } = result;
      saveMetaCloudConnection(deps.dataDir, deps.secretBox(), { ...connection, connectedAt: now() }, accessToken);
      return c.json({ connection: readMetaCloudConnection(deps.dataDir) ?? null });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post(`${EMBEDDED_SIGNUP_PATH}/register`, async (c) => {
    const config = guard(c);
    if (config instanceof Response) return config;
    const body: unknown = await c.req.json().catch(() => null);
    const pin = isRecord(body) ? optionalString(body.pin) : undefined;
    const saved = openMetaCloudConnection(deps.dataDir, deps.secretBox());
    if (!saved) return c.json({ error: 'No connected number to register' }, 404);
    if (saved.connection.registration !== 'needs_pin') return c.json({ connection: saved.connection });
    try {
      await registerEmbeddedSignupNumber(config, {
        phoneNumberId: saved.connection.phoneNumberId, pin: pin ?? '', accessToken: saved.accessToken,
      }, signupDeps);
      saveMetaCloudConnection(deps.dataDir, deps.secretBox(), { ...saved.connection, registration: 'registered' }, saved.accessToken);
      return c.json({ connection: readMetaCloudConnection(deps.dataDir) ?? null });
    } catch (error) {
      return errorResponse(c, error);
    }
  });
}

/** Registers the routes for the workspace data directory; an in-memory runtime has nowhere to save a connection. */
export function registerWorkspaceEmbeddedSignup(
  app: Hono, dataDir: string, context: { isVerifiedDashboardOwner: (c: Context) => boolean },
): void {
  if (!dataDir.trim() || dataDir === ':memory:') return;
  let box: McpSecretBox | undefined;
  registerMetaEmbeddedSignupRoutes(app, { dataDir, secretBox: () => (box ??= resolveMcpSecretBox({ dataDir })) }, context);
}
