/**
 * Live routes, moved out of api.ts (#270) with no behavior change: the isolated reply preview, the
 * server-sent event stream, the adaptive conversation style and the GitHub App webhook.
 */
import type { ApiDependencies } from './api';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ChatMessage } from '../domain/types';
import { handleGitHubWebhook } from './github-webhook';

// A short heartbeat survives reverse proxies that drop idle HTTP streams after 10 seconds.
export const SSE_KEEP_ALIVE_MS = 5000;

/** Registers the preview, live event stream, conversation style and GitHub webhook routes. */
export function registerLiveRoutes(app: Hono, deps: ApiDependencies): void {
  // Keep preview requests outside live conversations and customer history.
  app.post('/api/simulate', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000 ||
        (body.senderName !== undefined && (typeof body.senderName !== 'string' || body.senderName.length > 120))) {
      return c.json({ error: 'Enter a test message of up to 4,000 characters' }, 400);
    }

    const simulatedMsg: ChatMessage = {
      id: crypto.randomUUID(),
      chatId: `sim_${crypto.randomUUID()}@simulator.invalid`,
      sender: 'simulator_user',
      senderName: body.senderName?.trim() || 'عميل تجريبي',
      text: body.text.trim(),
      timestamp: Date.now(),
      isFromMe: false,
      type: 'text'
    };

    const result = await deps.moderatorAgent.processInboundMessage(simulatedMsg, { dryRun: true });
    c.header('Cache-Control', 'no-store');
    return c.json({
      success: true,
      simulatedMessage: simulatedMsg,
      decision: result.decision,
      draftCreated: result.draftCreated,
      shouldSendImmediately: result.shouldSendImmediately
    });
  });

  // Real-Time Server-Sent Events (SSE)
  app.get('/api/events', (c) => {
    // WA-019: refuse new streams once the broadcaster is at capacity.
    if (deps.sse.streamClientCount >= deps.sse.maxStreamClients) {
      return c.json({ error: 'Too many SSE clients connected' }, 503);
    }
    return streamSSE(c, async (stream) => {
      let pingInterval: ReturnType<typeof setInterval> | undefined;
      const stopPing = () => {
        if (pingInterval) {
          clearInterval(pingInterval);
          pingInterval = undefined;
        }
      };
      let resolveEndStream: (() => void) | undefined;
      const streamEnded = new Promise<void>((resolve) => {
        resolveEndStream = resolve;
      });
      let unsubscribe: (() => void) | null = null;
      const finish = () => {
        stopPing();
        unsubscribe?.();
        resolveEndStream?.();
      };
      // Broadcast writes are serialized and awaited per subscriber behind a
      // bounded queue; a slow client is disconnected so it reconnects and
      // resyncs from the authoritative snapshot instead of growing RAM.
      // #213: events carry `id`, so a reconnecting EventSource sends
      // Last-Event-ID and gets the gap replayed (or `resync_required` when
      // the gap is gone, and the client reloads its snapshot).
      unsubscribe = deps.sse.subscribeStream(
        async (msg) => {
          await stream.writeSSE({
            event: msg.event,
            data: JSON.stringify(msg.data),
            ...(msg.id ? { id: msg.id } : {}),
          });
        },
        {
          onDisconnect: () => {
            finish();
          },
          prelude: [{ event: 'connected', data: { timestamp: Date.now(), lastEventId: deps.sse.lastEventId } }],
          lastEventId: c.req.header('last-event-id') ?? c.req.query('lastEventId'),
        }
      );
      if (!unsubscribe) {
        // Lost a capacity race; ending here lets streamSSE close the stream.
        resolveEndStream?.();
        return;
      }

      // Keep alive interval; never leave more than one ping write pending.
      let pingInFlight = false;
      pingInterval = setInterval(() => {
        if (pingInFlight) return;
        pingInFlight = true;
        void stream
          .writeSSE({ event: 'ping', data: '{}' })
          .catch(() => {
            finish();
          })
          .finally(() => {
            pingInFlight = false;
          });
      }, deps.sseHeartbeatMs ?? SSE_KEEP_ALIVE_MS);

      stream.onAbort(() => {
        finish();
      });

      // Stay open until the client aborts or the broadcaster disconnects us;
      // the callback then returns and streamSSE closes the stream.
      await streamEnded;
    });
  });

  // Adaptive Conversation Style Routes
  app.get('/api/chats/:jid/style', (c) => {
    const jid = c.req.param('jid');
    const style = deps.memoryStore.getChatStyle(jid) || 'casual';
    return c.json({ style });
  });

  app.post('/api/chats/:jid/style', async (c) => {
    const jid = c.req.param('jid');
    const body: unknown = await c.req.json().catch(() => ({}));
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Invalid style payload' }, 400);
    }
    const value = 'style' in body ? body.style : undefined;
    const style = value === undefined ? 'casual' : value;
    if (style !== 'professional' && style !== 'casual' && style !== 'playful' && style !== 'assertive' && style !== 'empathetic') {
      return c.json({ error: 'Unsupported conversation style' }, 400);
    }
    deps.memoryStore.setChatStyle(jid, style);
    return c.json({ success: true, style });
  });

  // OpenReview GitHub App Webhook Endpoint
  app.post('/api/webhooks/github', async (c) => {
    // verifySignature verifies x-hub-signature-256 HMAC
    return handleGitHubWebhook(c);
  });
}
