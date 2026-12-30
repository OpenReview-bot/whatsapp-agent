import type { BaileysEventMap } from '@whiskeysockets/baileys';
import type { WhatsAppSocketPort } from '../transport/whatsapp-socket';

/**
 * #1054 Part 1: deterministic transport-swap simulator for demo mode.
 * Inbound events are injected locally; outbound send and pairing always
 * throw, so a demo session can never reach WhatsApp or Meta. The cockpit
 * QA fixture and demo share this factory instead of forking fake sockets.
 */

export class DemoTransportBlockedError extends Error {
  constructor(action: string) {
    super(`Demo mode: ${action} is blocked; the simulator transport never reaches a real network.`);
    this.name = 'DemoTransportBlockedError';
  }
}

type Listeners<M> = {
  [K in keyof M]?: Array<(payload: M[K]) => void | Promise<void>>;
};

/** Deterministic event port: injected payloads await every listener. */
export class DemoSocketEvents<M = BaileysEventMap> {
  private readonly listeners: Listeners<M> = {};

  on<K extends keyof M>(event: K, callback: (payload: M[K]) => void): void {
    const callbacks: Array<(payload: M[K]) => void | Promise<void>> = this.listeners[event] ?? [];
    callbacks.push(callback);
    this.listeners[event] = callbacks;
  }

  removeAllListeners(event: keyof M): void {
    delete this.listeners[event];
  }

  async emit<K extends keyof M>(event: K, payload: M[K]): Promise<void> {
    const callbacks = (this.listeners[event] ?? []).slice();
    for (const callback of callbacks) await callback(payload);
  }
}

export interface DemoSimulator {
  events: DemoSocketEvents;
  socketFactory: () => WhatsAppSocketPort;
  authStateFactory: () => Promise<{
    state: { creds: { registered: boolean } };
    saveCreds: () => Promise<void>;
  }>;
  versionProvider: () => Promise<{ version: [number, number, number] }>;
  /** Inject one synthetic inbound text message through the real pipeline. */
  injectInboundText(input: {
    id: string;
    remoteJid: string;
    pushName: string;
    text: string;
    timestampSeconds: number;
  }): Promise<void>;
}

/** Clearly synthetic demo account; never a real-looking personal number. */
export const DEMO_ACCOUNT_JID = '12025550100@s.whatsapp.net';

export function createDemoSimulator(accountJid: string = DEMO_ACCOUNT_JID): DemoSimulator {
  const events = new DemoSocketEvents();
  return {
    events,
    socketFactory: (): WhatsAppSocketPort => ({
      ev: events,
      user: { id: accountJid },
      authState: { creds: { registered: true } },
      end: async () => undefined,
      sendMessage: async () => {
        throw new DemoTransportBlockedError('sending a WhatsApp message');
      },
      sendPresenceUpdate: async () => undefined,
      requestPairingCode: async () => {
        throw new DemoTransportBlockedError('requesting a pairing code');
      },
      signalRepository: {
        lidMapping: {
          getPNForLID: async () => null,
          getLIDForPN: async () => null,
        },
      },
    }),
    authStateFactory: async () => ({
      state: { creds: { registered: true } },
      saveCreds: async () => undefined,
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] as [number, number, number] }),
    injectInboundText: async (input) => {
      await events.emit('messages.upsert', {
        type: 'notify',
        messages: [{
          key: { id: input.id, remoteJid: input.remoteJid, fromMe: false },
          messageTimestamp: input.timestampSeconds,
          pushName: input.pushName,
          message: { conversation: input.text },
        }],
      });
    },
  };
}

/**
 * Deterministic stub replies keyed by seed scenario id. Unknown scenarios
 * fail closed to a draft-only holding reply; there is no network path.
 */
export function createDemoStubReplies(scenarios: Readonly<Record<string, string>>) {
  return {
    replyFor(scenarioId: string): { text: string; draftOnly: boolean } {
      const text = scenarios[scenarioId];
      if (text !== undefined) return { text, draftOnly: false };
      return {
        text: 'شكرًا لرسالتك، هنراجع طلبك ونرد عليك قريبًا. (demo draft)',
        draftOnly: true,
      };
    },
  };
}
