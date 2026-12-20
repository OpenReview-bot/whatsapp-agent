import { readFileSync } from 'node:fs';
import {
  createDraftProvider,
  createUnavailableDraft,
  type DraftMountHealth,
  type DraftMountInfo,
  type DraftProvider,
} from './draft';
import {
  createGoogleAccessTokenSupplier,
  GoogleAccessTokenError,
  parseServiceAccountJson,
  type GoogleAccessTokenSupplier,
  type GoogleTokenFetch,
  type GoogleTokenSource,
} from './google-access-token';
import type { LlmProvider } from './llm-provider';
import type { VertexDraftAdapterOptions } from './vertex-draft';

/**
 * #258 slice 6: the production Vertex REST mount for the draft slot.
 *
 * Vertex drafting is off unless explicitly configured. Any `VERTEX_DRAFT_*`
 * variable marks the mount as intended; from there the contract is exact —
 * a pinned publisher model (`VERTEX_DRAFT_MODEL`, no default, no alias
 * translation), a project (`VERTEX_DRAFT_PROJECT`, falling back to the
 * runtime's `GOOGLE_CLOUD_PROJECT`), a location (`VERTEX_DRAFT_LOCATION`,
 * falling back to `GOOGLE_CLOUD_LOCATION`, then `global`), and a token
 * source: a service-account credential named by env var
 * (`VERTEX_DRAFT_SERVICE_ACCOUNT_JSON`) or credential file
 * (`VERTEX_DRAFT_SERVICE_ACCOUNT_FILE`, falling back to the ADC-style
 * `GOOGLE_APPLICATION_CREDENTIALS`), or the instance metadata endpoint
 * (`VERTEX_DRAFT_TOKEN_SOURCE=metadata`).
 *
 * Secret handling is env-name-only: configuration names where the
 * credential lives; its value is read once at mount construction, held
 * only inside the token supplier, and never logged, persisted, or echoed
 * in a refusal reason. Partial or invalid explicit configuration fails
 * closed as an unavailable slot naming the variables to fix — it never
 * silently substitutes the provider-backed implementation the operator
 * did not ask for. With no `VERTEX_DRAFT_*` configuration at all, the
 * provider-backed slot remains the default exactly as before.
 */

export type VertexDraftMount =
  | { readonly status: 'not_configured' }
  | { readonly status: 'invalid'; readonly reason: string }
  | {
      readonly status: 'ready';
      readonly options: VertexDraftAdapterOptions;
      readonly describe: DraftMountInfo & { readonly modelId: string };
      readonly supplier: GoogleAccessTokenSupplier;
    };

export interface VertexDraftMountDeps {
  readonly fetch?: GoogleTokenFetch;
  readonly readFile?: (path: string) => string;
  readonly now?: () => number;
}

type MountEnv = Record<string, string | undefined>;

const VERTEX_VARS = [
  'VERTEX_DRAFT_PROJECT', 'VERTEX_DRAFT_LOCATION', 'VERTEX_DRAFT_MODEL',
  'VERTEX_DRAFT_SERVICE_ACCOUNT_JSON', 'VERTEX_DRAFT_SERVICE_ACCOUNT_FILE', 'VERTEX_DRAFT_TOKEN_SOURCE',
] as const;

function envValue(env: MountEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function invalid(reason: string): VertexDraftMount {
  return { status: 'invalid', reason: `Vertex draft mount is configured but invalid: ${reason}` };
}

function resolveTokenSource(env: MountEnv, readFile: (path: string) => string): GoogleTokenSource | VertexDraftMount {
  const declared = envValue(env, 'VERTEX_DRAFT_TOKEN_SOURCE')?.toLowerCase();
  if (declared !== undefined && declared !== 'service_account' && declared !== 'metadata') {
    return invalid('VERTEX_DRAFT_TOKEN_SOURCE must be service_account or metadata');
  }
  const inlineJson = envValue(env, 'VERTEX_DRAFT_SERVICE_ACCOUNT_JSON');
  const credentialFile = envValue(env, 'VERTEX_DRAFT_SERVICE_ACCOUNT_FILE') ?? envValue(env, 'GOOGLE_APPLICATION_CREDENTIALS');
  if (declared === 'metadata') {
    if (inlineJson || credentialFile) {
      return invalid('VERTEX_DRAFT_TOKEN_SOURCE=metadata conflicts with a configured service-account credential; choose one token source');
    }
    return { kind: 'metadata' };
  }
  if (!inlineJson && !credentialFile) {
    return invalid('no token source: set VERTEX_DRAFT_SERVICE_ACCOUNT_JSON, VERTEX_DRAFT_SERVICE_ACCOUNT_FILE (or GOOGLE_APPLICATION_CREDENTIALS), or VERTEX_DRAFT_TOKEN_SOURCE=metadata');
  }
  let json = inlineJson;
  if (!json && credentialFile) {
    try {
      json = readFile(credentialFile);
    } catch {
      return invalid('the service-account credential file named by VERTEX_DRAFT_SERVICE_ACCOUNT_FILE could not be read');
    }
  }
  try {
    return { kind: 'service_account', serviceAccount: parseServiceAccountJson(json ?? '') };
  } catch (error) {
    const code = error instanceof GoogleAccessTokenError ? error.code : 'invalid_config';
    return invalid(`the service-account credential is not a valid Google service-account JSON (${code}); check its type, client email, signing key, and token endpoint`);
  }
}

export function resolveVertexDraftMount(env: MountEnv = process.env, deps: VertexDraftMountDeps = {}): VertexDraftMount {
  const configured = VERTEX_VARS.some((name) => envValue(env, name) !== undefined);
  if (!configured) return { status: 'not_configured' };

  const modelId = envValue(env, 'VERTEX_DRAFT_MODEL');
  if (!modelId) return invalid('VERTEX_DRAFT_MODEL must name the exact approved publisher model id; there is no default draft model');
  const projectId = envValue(env, 'VERTEX_DRAFT_PROJECT') ?? envValue(env, 'GOOGLE_CLOUD_PROJECT');
  if (!projectId) return invalid('VERTEX_DRAFT_PROJECT (or GOOGLE_CLOUD_PROJECT) must name the Google Cloud project');
  const location = envValue(env, 'VERTEX_DRAFT_LOCATION') ?? envValue(env, 'GOOGLE_CLOUD_LOCATION') ?? 'global';

  const source = resolveTokenSource(env, deps.readFile ?? ((path) => readFileSync(path, 'utf8')));
  if ('status' in source) return source;

  const supplier = createGoogleAccessTokenSupplier({ source, fetch: deps.fetch, now: deps.now });
  const fetchImpl: GoogleTokenFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const describe: DraftMountInfo & { modelId: string } = {
    implementation: 'vertex-rest',
    tokenSource: source.kind,
    projectId,
    location,
    modelId,
  };
  return {
    status: 'ready',
    supplier,
    describe,
    options: {
      projectId,
      location,
      modelId,
      getAccessToken: (signal) => supplier.getAccessToken(signal),
      fetch: fetchImpl,
    },
  };
}

export type VertexDraftTokenProbe =
  | { readonly status: 'not_configured' }
  | { readonly status: 'invalid'; readonly reason: string }
  | { readonly status: 'verified'; readonly describe: DraftMountInfo & { readonly modelId: string } }
  | { readonly status: 'refused'; readonly code: string; readonly describe: DraftMountInfo & { readonly modelId: string } };

/**
 * Doctor's live mount-health probe: mints one access token through the
 * configured supplier (bounded by the supplier's own timeout) without
 * dispatching a generation request. Refusals carry the typed code only.
 */
export async function probeVertexDraftToken(env: MountEnv = process.env, deps: VertexDraftMountDeps = {}): Promise<VertexDraftTokenProbe> {
  const mount = resolveVertexDraftMount(env, deps);
  if (mount.status !== 'ready') return mount;
  try {
    await mount.supplier.getAccessToken(AbortSignal.timeout(10_000));
    return { status: 'verified', describe: mount.describe };
  } catch (error) {
    const code = error instanceof GoogleAccessTokenError ? error.code : 'token_exchange_failed';
    return { status: 'refused', code, describe: mount.describe };
  }
}

export interface HostDraftProviderOptions extends VertexDraftMountDeps {
  /** Active LLM provider for the provider-backed default when Vertex is not configured. */
  readonly provider?: LlmProvider;
  readonly env?: MountEnv;
  /** Model to pin the provider-backed implementation to; defaults to the provider's default model. */
  readonly modelId?: string;
}

/**
 * The production composition point for the draft slot: the Vertex REST
 * mount when explicitly configured, the provider-backed slot otherwise,
 * and an honest unavailable slot when explicit Vertex configuration is
 * invalid. Server, doctor, and the capability contract all build through
 * here so they can never disagree about which implementation is mounted.
 */
export function createHostDraftProvider(options: HostDraftProviderOptions = {}): DraftProvider {
  const mount = resolveVertexDraftMount(options.env ?? process.env, options);
  if (mount.status === 'invalid') return createUnavailableDraft(mount.reason);
  if (mount.status === 'not_configured') {
    return createDraftProvider({ provider: options.provider, modelId: options.modelId });
  }
  const slot = createDraftProvider({ vertex: mount.options });
  if (!slot.available) return slot;
  const health = (): DraftMountHealth => {
    const token = mount.supplier.health();
    return { ...mount.describe, tokenCached: token.tokenCached, tokenExpiresInSec: token.tokenExpiresInSec };
  };
  return { ...slot, mount: mount.describe, health };
}
