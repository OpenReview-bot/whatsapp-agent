import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { READ_MCP_PATH, readRuntimeAttachConfig } from '../server/runtime-attach';

export interface RuntimeAttachClientConfig {
  token: string;
  runtimeId: string;
  port: number;
  certificate: string;
  /** #200: ask the owner runtime for the delivery tools, not just the reads. */
  write: boolean;
  /** #201: ask the owner runtime for the pairing tools instead. Never together with write. */
  pair?: boolean;
}

export function readRuntimeAttachClientConfig(env: Readonly<Record<string, string | undefined>>): RuntimeAttachClientConfig {
  const config = readRuntimeAttachConfig({
    RUNTIME_ATTACH_TOKEN: env.RUNTIME_ATTACH_TOKEN,
    RUNTIME_ATTACH_ID: env.RUNTIME_ATTACH_ID,
    RUNTIME_ATTACH_PORT: env.RUNTIME_ATTACH_PORT,
    AGENT_DASHBOARD_TOKEN: env.AGENT_DASHBOARD_TOKEN,
    AGENT_CAPABILITIES_OWNER_TOKEN: env.AGENT_CAPABILITIES_OWNER_TOKEN,
  });
  if (!config || !env.RUNTIME_ATTACH_CA_FILE) throw new Error('Attach requires explicit runtime identity, port, token and pinned certificate file');
  // #200: the owner's opt-in is the same RUNTIME_ATTACH_WRITE switch on both sides. The client's own
  // transport is pinned TLS by construction - it refuses to run without a pinned certificate file and
  // refuses any origin but the loopback runtime - so the plaintext rule the reader enforces for the
  // listener does not apply here. The runtime still decides the grant: it returns the write scope only
  // when its own configuration allows writes.
  const write = env.RUNTIME_ATTACH_WRITE === '1';
  const pair = env.RUNTIME_ATTACH_PAIR === '1';
  // One attached session holds one scope, so a client asks for writes or for pairing, not both.
  if (write && pair) throw new Error('Attach asks for one grant: set RUNTIME_ATTACH_WRITE or RUNTIME_ATTACH_PAIR, not both');
  return {
    ...config,
    certificate: readFileSync(env.RUNTIME_ATTACH_CA_FILE, 'utf8'),
    write,
    ...(pair ? { pair } : {}),
  };
}

/** The proof header a negotiated grant travels in. */
interface GrantProof { header: 'x-runtime-write-grant' | 'x-runtime-pair-grant'; value: string }

function attachFetch(config: RuntimeAttachClientConfig, grant?: GrantProof) {
  const pinned = new X509Certificate(config.certificate);
  const origin = 'https://127.0.0.1:' + config.port;
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin !== origin || !['/internal/runtime/v1/attach', READ_MCP_PATH].includes(url.pathname) || url.search || url.hash) {
      throw new Error('FORBIDDEN: unexpected runtime endpoint');
    }
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer ' + config.token);
    headers.set('x-runtime-id', config.runtimeId);
    headers.set('x-runtime-protocol-version', '1');
    headers.delete('x-runtime-write-grant');
    headers.delete('x-runtime-pair-grant');
    if (grant && url.pathname === READ_MCP_PATH) headers.set(grant.header, grant.value);
    const timeout = AbortSignal.timeout(10_000);
    try {
      const options: RequestInit & { tls: { ca: string; rejectUnauthorized: boolean; checkServerIdentity: (host: string, peer: PeerCertificate) => Error | undefined } } = {
        ...init,
        headers,
        redirect: 'error',
        keepalive: false,
        signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
        tls: {
          ca: config.certificate,
          rejectUnauthorized: true,
          checkServerIdentity: (host, peer) => {
            if (!peer.raw || !new X509Certificate(peer.raw).raw.equals(pinned.raw)) return new Error('Runtime certificate mismatch');
            return checkServerIdentity(host, peer);
          },
        },
      };
      return await fetch(url, options);
    } catch {
      // Do not expose request credentials, peer-supplied text or private paths.
      throw new Error('UNAVAILABLE: trusted runtime endpoint could not be reached');
    }
  };
}

function attachFailure(status: number): string {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 409) return 'VERSION_MISMATCH';
  return 'UNAVAILABLE';
}

async function negotiateRuntimeAttach(config: RuntimeAttachClientConfig): Promise<GrantProof | undefined> {
  const scope = config.pair ? 'runtime:attach:pair' : config.write ? 'runtime:attach:write' : 'runtime:attach';
  const response = await attachFetch(config)('https://127.0.0.1:' + config.port + '/internal/runtime/v1/attach', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runtimeId: config.runtimeId, protocolVersion: 1, scope }),
  });
  if (!response.ok) throw new Error(attachFailure(response.status) + ': runtime attach rejected');
  const result: unknown = await response.json();
  if (!result || typeof result !== 'object' || !('runtimeId' in result) || result.runtimeId !== config.runtimeId) {
    throw new Error('FORBIDDEN: runtime identity mismatch');
  }
  if (!('protocolVersion' in result) || result.protocolVersion !== 1) throw new Error('VERSION_MISMATCH: runtime protocol');
  if (!('grants' in result) || !Array.isArray(result.grants) || result.grants.length !== 1 || result.grants[0] !== scope) {
    throw new Error('FORBIDDEN: runtime grant mismatch');
  }
  const proofShape = /^[A-Za-z0-9_-]{43}[.][A-Za-z0-9_-]{43}$/;
  if (config.pair) {
    if (!('pairGrant' in result) || typeof result.pairGrant !== 'string' || !proofShape.test(result.pairGrant)) {
      throw new Error('FORBIDDEN: missing runtime pairing grant proof');
    }
    return { header: 'x-runtime-pair-grant', value: result.pairGrant };
  }
  if (!config.write) return undefined;
  if (!('writeGrant' in result) || typeof result.writeGrant !== 'string' || !proofShape.test(result.writeGrant)) {
    throw new Error('FORBIDDEN: missing runtime write grant proof');
  }
  return { header: 'x-runtime-write-grant', value: result.writeGrant };
}

export async function verifyRuntimeAttach(config: RuntimeAttachClientConfig): Promise<void> {
  await negotiateRuntimeAttach(config);
}

/** A negotiated MCP client on the owner runtime, holding whatever single grant the config asks for. */
export async function connectAttachedClient(config: RuntimeAttachClientConfig): Promise<Client> {
  const grant = await negotiateRuntimeAttach(config);
  const remote = new Client({ name: 'whatsapp-runtime-attach', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('https://127.0.0.1:' + config.port + READ_MCP_PATH), {
    fetch: attachFetch(config, grant),
    requestInit: { redirect: 'error' },
  });
  try {
    await remote.connect(transport, { timeout: 10_000 });
  } catch (error) {
    await remote.close();
    throw error;
  }
  return remote;
}

export async function createAttachedMcpRuntime(config: RuntimeAttachClientConfig) {
  const remote = await connectAttachedClient(config);
  const server = new Server({ name: 'fable-agentic-whatsapp', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, (request, extra) =>
    remote.listTools(request.params, { timeout: 10_000, signal: extra.signal }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    CallToolResultSchema.parse(await remote.callTool(request.params, CallToolResultSchema, { timeout: 10_000, signal: extra.signal })));
  return { server, shutdown: () => remote.close() };
}
