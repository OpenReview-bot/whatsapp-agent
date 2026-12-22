/**
 * #201 slice 3 (picks 1A and 3A): pair through the running agent instead of
 * opening a second socket. The CLI holds the separate `runtime:attach:pair`
 * grant on the pinned-TLS attach channel, asks the agent to start pairing,
 * and shows the pairing code or renders the QR in the terminal. The QR text
 * and the code go only to the terminal: nothing here logs or stores them.
 */

export interface PairingToolCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface PairingView {
  state: string;
  pairingCode?: string;
  qrText?: string;
}

export interface PairThroughOwnerOptions {
  caller: PairingToolCaller;
  phone?: string;
  /** Shows a pairing code or a rendered QR on the terminal. */
  show: (kind: 'code' | 'qr', value: string) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
}

export type PairOutcome = 'connected' | 'already_connected' | 'timed_out';

function readView(result: unknown): PairingView {
  const content = result && typeof result === 'object' ? Reflect.get(result, 'content') : undefined;
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = first && typeof first === 'object' ? Reflect.get(first, 'text') : undefined;
  if (typeof text !== 'string') throw new Error('The agent returned no pairing state');
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('The agent returned no pairing state');
  const state = Reflect.get(parsed, 'state');
  const pairingCode = Reflect.get(parsed, 'pairingCode');
  const qrText = Reflect.get(parsed, 'qrText');
  if (typeof state !== 'string') throw new Error('The agent returned no pairing state');
  return {
    state,
    ...(typeof pairingCode === 'string' ? { pairingCode } : {}),
    ...(typeof qrText === 'string' ? { qrText } : {}),
  };
}

export async function pairThroughOwner(options: PairThroughOwnerOptions): Promise<PairOutcome> {
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.timeoutMs ?? 180_000);
  const pollMs = options.pollMs ?? 1_000;
  const current = readView(await options.caller.callTool('whatsapp_get_pairing', {}));
  if (current.state === 'connected') return 'already_connected';
  await options.caller.callTool('whatsapp_connect_whatsapp', options.phone ? { pairingPhoneNumber: options.phone } : {});
  let shownCode: string | undefined;
  let shownQr: string | undefined;
  while (now() < deadline) {
    const view = readView(await options.caller.callTool('whatsapp_get_pairing', {}));
    if (view.state === 'connected') return 'connected';
    if (view.pairingCode && view.pairingCode !== shownCode) {
      shownCode = view.pairingCode;
      await options.show('code', view.pairingCode);
    }
    // WhatsApp rotates the QR; show each new one.
    if (view.qrText && view.qrText !== shownQr) {
      shownQr = view.qrText;
      await options.show('qr', view.qrText);
    }
    await sleep(pollMs);
  }
  return 'timed_out';
}
