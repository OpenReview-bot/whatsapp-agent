import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Context, Hono } from 'hono';
import { createWhatsAppMcpServer, type WhatsAppMcpServerDeps } from './server';
import { createTrifectaState } from './trifecta-guard';
import type { McpToolTransport } from './tool-registry';
import { describeErrorDetail, logEvent } from '../observability/safe-log';

const FALLBACK_TRANSPORT: McpToolTransport = {
  getState: () => ({ state: 'disconnected', updatedAt: Date.now() }),
  sendMessage: async () => {
    throw new Error('WhatsApp transport is not enabled in this runtime profile');
  },
  sendReaction: async () => {
    throw new Error('WhatsApp transport is not enabled in this runtime profile');
  },
};

export interface McpHttpRouteDeps extends Omit<WhatsAppMcpServerDeps, 'whatsappClient'> {
  whatsappClient?: McpToolTransport;
  isAuthorized: (c: Context) => boolean | Promise<boolean>;
}

export function createMcpHttpHandler(deps: Omit<McpHttpRouteDeps, 'isAuthorized'>) {
  // #581: stateless HTTP creates a server per request, so the trifecta
  // session state (taint) is shared across this handler's requests.
  const trifectaState = deps.trifectaState ?? createTrifectaState();
  return async (request: Request): Promise<Response> => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createWhatsAppMcpServer({
      ...deps,
      trifectaState,
      whatsappClient: deps.whatsappClient ?? FALLBACK_TRANSPORT,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch((err: unknown) => {
        logEvent('warn', 'mcp_http_close_failed', { error: describeErrorDetail(err) });
      });
    }
  };
}

export function registerMcpHttpRoute(app: Hono, deps: McpHttpRouteDeps): void {
  const handle = createMcpHttpHandler(deps);
  app.all('/mcp', async (c) => {
    if (!(await deps.isAuthorized(c))) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    return handle(c.req.raw);
  });
}
