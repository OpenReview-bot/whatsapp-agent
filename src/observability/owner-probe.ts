/**
 * #201 slice 1: ask the running agent (the WhatsApp session owner) for its
 * live state over its own readiness endpoint, so `doctor` and `pair` can tell
 * "not running" apart from "running" without opening the session themselves.
 * `/readyz` is unauthenticated and carries no secrets; nothing here touches
 * the session directory or its ownership lock.
 */

export type OwnerProbe =
  | { reachable: false; address: string }
  | { reachable: true; address: string; ready: boolean; transportMode: string; transportState: string };

export interface OwnerProbeOptions {
  env: Record<string, string | undefined>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

const WILDCARD_HOSTS = new Set(['', '0.0.0.0', '::', '[::]']);

/** The loopback-first address the local agent listens on, from the same PORT/HOST it reads. */
export function localOwnerAddress(env: Record<string, string | undefined>): string {
  const port = Number(env.PORT || 3000);
  const host = (env.HOST ?? '').trim();
  const target = WILDCARD_HOSTS.has(host) ? '127.0.0.1' : host;
  const bracketed = target.includes(':') && !target.startsWith('[') ? `[${target}]` : target;
  return `${bracketed}:${Number.isInteger(port) && port > 0 ? port : 3000}`;
}

function readTransport(body: unknown): { ready: boolean; mode: string; state: string } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const { status, checks } = body as { status?: unknown; checks?: unknown };
  if (status !== 'ready' && status !== 'unready') return undefined;
  const transport = checks && typeof checks === 'object' ? (checks as { transport?: unknown }).transport : undefined;
  if (!transport || typeof transport !== 'object') return undefined;
  const { mode, state } = transport as { mode?: unknown; state?: unknown };
  if (typeof mode !== 'string' || typeof state !== 'string') return undefined;
  return { ready: status === 'ready', mode, state };
}

/** Never throws: anything that is not this agent's readiness answer reads as not reachable. */
export async function probeOwner(options: OwnerProbeOptions): Promise<OwnerProbe> {
  const address = localOwnerAddress(options.env);
  const fetchImpl = options.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  try {
    const response = await fetchImpl(`http://${address}/readyz`, {
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 2000),
    });
    const transport = readTransport(await response.json());
    if (!transport) return { reachable: false, address };
    return { reachable: true, address, ready: transport.ready, transportMode: transport.mode, transportState: transport.state };
  } catch {
    return { reachable: false, address };
  }
}

/**
 * The reason `cli pair` must not start its own socket, or undefined when no
 * agent answers. A running agent owns the session; pairing goes through it.
 */
export function pairRefusal(probe: OwnerProbe): string | undefined {
  if (!probe.reachable) return undefined;
  if (probe.transportMode !== 'baileys') {
    return `The agent at ${probe.address} runs the ${probe.transportMode} transport, which needs no device pairing.`;
  }
  return `The agent is running at ${probe.address} and owns the WhatsApp session (state: ${probe.transportState}). Pair from its dashboard, or stop the agent first and run this again.`;
}
