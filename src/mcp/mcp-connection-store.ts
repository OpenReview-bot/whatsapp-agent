/**
 * Persistent SQLite store for owner-managed external MCP connections, sealed
 * credentials/OAuth tokens, approval policies, and per-chat forced tool overrides.
 *
 * All schema changes flow through `runMigrations` (FL-070). Sensitive fields
 * are AES-256-GCM sealed with AAD binding before writing to SQLite.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { addColumnIfMissing, runMigrations } from '../persistence/sqlite/migrations';
import {
  openSecretJson,
  sealSecretJson,
  type McpSecretBox,
} from './mcp-secret-box';
import {
  buildMaskedConfig,
  collectSecretKeys,
  mergeConnectionSecrets,
  normalizeApprovalPolicy,
  normalizeAuthMode,
  normalizeTransport,
  parseJsonUnknown,
  parseSecretsRecord,
  parseToolPoliciesRecord,
  type MaskedMcpConfig,
  type McpConnectionSecrets,
} from './mcp-store-helpers';
import type {
  McpApprovalPolicy,
  McpAuthMode,
  McpChatToolOverride,
  McpServerConfig,
  McpToolPolicyOverride,
  McpToolRisk,
  McpTransportType,
} from './mcp-client-types';
import { isRecord, isStringRecord } from './records';
import { describeError, logEvent } from '../observability/safe-log';

export type { MaskedMcpConfig, McpConnectionSecrets } from './mcp-store-helpers';
export { SECRET_MASK } from './mcp-store-helpers';

export interface StoredMcpConnection {
  id: string;
  name: string;
  presetId?: string;
  transport: McpTransportType;
  enabled: boolean;
  brandId?: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  authMode: McpAuthMode;
  approvalPolicy: McpApprovalPolicy;
  defaultRisk: McpToolRisk;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  toolPolicies: Record<string, McpToolPolicyOverride>;
  sessionId?: string;
  lastEventId?: string;
  hasSecrets: boolean;
  secretKeys: string[];
  secrets: McpConnectionSecrets;
  /** Set when the stored credentials could not be decrypted (wrong or rotated vault key). */
  secretsUnreadable?: true;
  createdAt: number;
  updatedAt: number;
}

export interface SafeMcpConnectionSummary {
  id: string;
  name: string;
  presetId?: string;
  transport: McpTransportType;
  enabled: boolean;
  brandId?: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  authMode: McpAuthMode;
  approvalPolicy: McpApprovalPolicy;
  defaultRisk: McpToolRisk;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  toolPolicies: Record<string, McpToolPolicyOverride>;
  hasSecrets: boolean;
  secretKeys: string[];
  maskedConfig: MaskedMcpConfig;
  hasOAuthTokens: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertMcpConnectionInput {
  id?: string;
  name: string;
  presetId?: string;
  transport: McpTransportType;
  enabled?: boolean;
  brandId?: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  authMode?: McpAuthMode;
  approvalPolicy?: McpApprovalPolicy;
  defaultRisk?: McpToolRisk;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  toolPolicies?: Record<string, McpToolPolicyOverride>;
  secrets?: McpConnectionSecrets;
  replaceSecrets?: boolean;
}

export interface StoredMcpOAuthState {
  serverId: string;
  expectedIssuer?: string;
  clientInfo?: Record<string, unknown>;
  tokens?: Record<string, unknown>;
  codeVerifier?: string;
  pendingState?: string;
  pendingAuthUrl?: string;
  updatedAt: number;
}

interface RawConnectionRow {
  id: string;
  name: string;
  preset_id: string | null;
  transport: string;
  enabled: number;
  brand_id: string | null;
  url: string | null;
  command: string | null;
  args_json: string | null;
  cwd: string | null;
  auth_mode: string;
  approval_policy?: string | null;
  sealed_secrets: string | null;
  default_risk: string;
  timeout_ms: number | null;
  connect_timeout_ms: number | null;
  tool_policies_json: string | null;
  session_id: string | null;
  last_event_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RawOAuthRow {
  server_id: string;
  expected_issuer: string | null;
  sealed_client_info: string | null;
  sealed_tokens: string | null;
  sealed_verifier: string | null;
  pending_state: string | null;
  pending_auth_url: string | null;
  updated_at: number;
}

export class McpConnectionStore {
  constructor(
    private readonly db: Database,
    private readonly secretBox: McpSecretBox,
  ) {
    runMigrations(this.db, 'mcp.connections', [
      {
        version: 1,
        name: 'mcp_connections_and_overrides',
        up: (conn) => {
          conn.run(`
            CREATE TABLE IF NOT EXISTS mcp_connections (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL UNIQUE,
              preset_id TEXT,
              transport TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1,
              brand_id TEXT,
              url TEXT,
              command TEXT,
              args_json TEXT,
              cwd TEXT,
              auth_mode TEXT NOT NULL DEFAULT 'none',
              sealed_secrets TEXT,
              default_risk TEXT NOT NULL DEFAULT 'mutating',
              timeout_ms INTEGER,
              connect_timeout_ms INTEGER,
              tool_policies_json TEXT,
              session_id TEXT,
              last_event_id TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
          `);
          conn.run(`
            CREATE TABLE IF NOT EXISTS mcp_oauth_state (
              server_id TEXT PRIMARY KEY,
              expected_issuer TEXT,
              sealed_client_info TEXT,
              sealed_tokens TEXT,
              sealed_verifier TEXT,
              pending_state TEXT,
              pending_auth_url TEXT,
              updated_at INTEGER NOT NULL
            );
          `);
          conn.run(`
            CREATE TABLE IF NOT EXISTS mcp_chat_tool_overrides (
              chat_id TEXT PRIMARY KEY,
              forced_tools_json TEXT NOT NULL,
              updated_at INTEGER NOT NULL
            );
          `);
          conn.run('CREATE INDEX IF NOT EXISTS idx_mcp_oauth_pending_state ON mcp_oauth_state(pending_state);');
        },
      },
      {
        version: 2,
        name: 'mcp_connection_approval_policy',
        up: (conn) => {
          addColumnIfMissing(conn, 'mcp_connections', 'approval_policy', "approval_policy TEXT NOT NULL DEFAULT 'write_only'");
        },
      },
    ]);
  }

  private decodeRow(row: RawConnectionRow): StoredMcpConnection {
    let secrets: McpConnectionSecrets = {};
    let decryptFailed = false;
    if (row.sealed_secrets) {
      try {
        secrets = parseSecretsRecord(openSecretJson(this.secretBox, `${row.id}:secrets`, row.sealed_secrets));
      } catch (err) {
        decryptFailed = true;
        logEvent('warn', 'mcp_connection_secret_decrypt_failed', {
          serverId: row.id,
          error: describeError(err),
        });
      }
    }
    const argsRaw = parseJsonUnknown(row.args_json);
    const args = Array.isArray(argsRaw) && argsRaw.every((v) => typeof v === 'string') ? argsRaw : undefined;
    const toolPolicies = parseToolPoliciesRecord(parseJsonUnknown(row.tool_policies_json));
    const secretKeys = collectSecretKeys(secrets);
    return {
      id: row.id,
      name: row.name,
      presetId: row.preset_id ?? undefined,
      transport: normalizeTransport(row.transport),
      enabled: !decryptFailed && row.enabled !== 0,
      brandId: row.brand_id ?? undefined,
      url: row.url ?? undefined,
      command: row.command ?? undefined,
      args,
      cwd: row.cwd ?? undefined,
      authMode: normalizeAuthMode(row.auth_mode),
      approvalPolicy: normalizeApprovalPolicy(row.approval_policy),
      defaultRisk: row.default_risk === 'readOnly' ? 'readOnly' : 'mutating',
      timeoutMs: row.timeout_ms ?? undefined,
      connectTimeoutMs: row.connect_timeout_ms ?? undefined,
      toolPolicies,
      sessionId: row.session_id ?? undefined,
      lastEventId: row.last_event_id ?? undefined,
      hasSecrets: secretKeys.length > 0,
      secretKeys,
      secrets,
      ...(decryptFailed ? { secretsUnreadable: true as const } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * The sealed credentials and enabled flag to write for an update. When the stored credentials
   * cannot be decrypted, an edit that does not replace them keeps the ciphertext and the stored
   * enabled flag as they are, so restoring the right vault key recovers them. Merging new values
   * into credentials nobody can read is refused.
   */
  private sealedForUpdate(
    id: string, existing: StoredMcpConnection | undefined, input: UpsertMcpConnectionInput,
  ): { sealedSecrets: string | null; storedEnabled?: boolean } {
    if (existing?.secretsUnreadable && !input.replaceSecrets) {
      if (input.secrets && collectSecretKeys(input.secrets).length > 0) {
        throw new Error('Stored MCP credentials cannot be decrypted; replace them instead of merging');
      }
      const raw = this.db.query<{ sealed_secrets: string | null; enabled: number }, [string]>(
        'SELECT sealed_secrets, enabled FROM mcp_connections WHERE id = ?;',
      ).get(existing.id);
      return { sealedSecrets: raw?.sealed_secrets ?? null, storedEnabled: raw ? raw.enabled !== 0 : undefined };
    }
    const finalSecrets = mergeConnectionSecrets(existing?.secrets, input.secrets, input.replaceSecrets);
    return {
      sealedSecrets: collectSecretKeys(finalSecrets).length > 0
        ? sealSecretJson(this.secretBox, `${id}:secrets`, finalSecrets)
        : null,
    };
  }

  listConnections(): StoredMcpConnection[] {
    const rows = this.db.query<RawConnectionRow, []>(
      'SELECT * FROM mcp_connections ORDER BY created_at ASC, name ASC;',
    ).all();
    return rows.map((row) => this.decodeRow(row));
  }

  getConnection(idOrName: string): StoredMcpConnection | undefined {
    const row = this.db.query<RawConnectionRow, [string, string]>(
      'SELECT * FROM mcp_connections WHERE id = ? OR name = ? LIMIT 1;',
    ).get(idOrName, idOrName);
    return row ? this.decodeRow(row) : undefined;
  }

  upsertConnection(input: UpsertMcpConnectionInput): StoredMcpConnection {
    const cleanName = input.name.trim();
    if (!cleanName) throw new Error('MCP connection name is required');
    const existing = input.id ? this.getConnection(input.id) : this.getConnection(cleanName);
    const id = existing?.id ?? input.id?.trim() ?? `mcp_${randomUUID()}`;
    const now = Date.now();
    const createdAt = existing?.createdAt ?? now;
    const { sealedSecrets, storedEnabled } = this.sealedForUpdate(id, existing, input);

    const toolPolicies = input.toolPolicies ?? existing?.toolPolicies ?? {};
    const authMode = input.authMode ?? existing?.authMode ?? 'none';
    const approvalPolicy = input.approvalPolicy ?? existing?.approvalPolicy ?? 'write_only';
    const enabled = input.enabled ?? storedEnabled ?? existing?.enabled ?? true;
    const defaultRisk = input.defaultRisk ?? existing?.defaultRisk ?? 'mutating';

    this.db.run(
      `INSERT INTO mcp_connections (
        id, name, preset_id, transport, enabled, brand_id, url, command, args_json, cwd,
        auth_mode, approval_policy, sealed_secrets, default_risk, timeout_ms, connect_timeout_ms,
        tool_policies_json, session_id, last_event_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        preset_id = excluded.preset_id,
        transport = excluded.transport,
        enabled = excluded.enabled,
        brand_id = excluded.brand_id,
        url = excluded.url,
        command = excluded.command,
        args_json = excluded.args_json,
        cwd = excluded.cwd,
        auth_mode = excluded.auth_mode,
        approval_policy = excluded.approval_policy,
        sealed_secrets = excluded.sealed_secrets,
        default_risk = excluded.default_risk,
        timeout_ms = excluded.timeout_ms,
        connect_timeout_ms = excluded.connect_timeout_ms,
        tool_policies_json = excluded.tool_policies_json,
        updated_at = excluded.updated_at;`,
      [
        id, cleanName, input.presetId ?? existing?.presetId ?? null, input.transport,
        enabled ? 1 : 0, input.brandId ?? existing?.brandId ?? null, input.url ?? null,
        input.command ?? null, input.args ? JSON.stringify(input.args) : null, input.cwd ?? null,
        authMode, approvalPolicy, sealedSecrets, defaultRisk, input.timeoutMs ?? null,
        input.connectTimeoutMs ?? null, JSON.stringify(toolPolicies),
        existing?.sessionId ?? null, existing?.lastEventId ?? null, createdAt, now,
      ],
    );

    const saved = this.getConnection(id);
    if (!saved) throw new Error('Failed to reload saved MCP connection');
    return saved;
  }

  deleteConnection(idOrName: string): boolean {
    const existing = this.getConnection(idOrName);
    if (!existing) return false;
    this.db.run('DELETE FROM mcp_oauth_state WHERE server_id = ?;', [existing.id]);
    this.db.run('DELETE FROM mcp_connections WHERE id = ?;', [existing.id]);
    return true;
  }

  updateToolPolicy(idOrName: string, toolName: string, policy: McpToolPolicyOverride): StoredMcpConnection | undefined {
    const existing = this.getConnection(idOrName);
    if (!existing) return undefined;
    const nextPolicies = { ...existing.toolPolicies, [toolName]: policy };
    this.db.run('UPDATE mcp_connections SET tool_policies_json = ?, updated_at = ? WHERE id = ?;', [
      JSON.stringify(nextPolicies), Date.now(), existing.id,
    ]);
    return this.getConnection(existing.id);
  }

  /** Forget a resumable HTTP session the server no longer knows, so the next connect initializes. */
  clearSessionResume(idOrName: string): void {
    const existing = this.getConnection(idOrName);
    if (!existing) return;
    this.db.run(
      'UPDATE mcp_connections SET session_id = NULL, last_event_id = NULL, updated_at = ? WHERE id = ?;',
      [Date.now(), existing.id],
    );
  }

  /**
   * Merge new values into a built-in connector's sealed config, for a platform that rotates its
   * refresh token on every use (#1047). Other secrets and the row's settings stay as they are.
   * With `expected`, the write only lands while each named key still holds that value, and the
   * check and the write run in one synchronous call. Returns false when nothing was written.
   */
  mergeConnectorConfig(idOrName: string, patch: Record<string, string>, expected?: Record<string, string>): boolean {
    const existing = this.getConnection(idOrName);
    if (!existing || existing.secretsUnreadable) return false;
    const stored = existing.secrets.connectorConfig ?? {};
    if (expected && Object.entries(expected).some(([key, value]) => stored[key] !== value)) return false;
    const merged = mergeConnectionSecrets(existing.secrets, { connectorConfig: patch }, false);
    this.db.run(
      'UPDATE mcp_connections SET sealed_secrets = ?, updated_at = ? WHERE id = ?;',
      [sealSecretJson(this.secretBox, `${existing.id}:secrets`, merged), Date.now(), existing.id],
    );
    return true;
  }

  updateSessionResume(idOrName: string, sessionId?: string, lastEventId?: string): void {
    const existing = this.getConnection(idOrName);
    if (!existing) return;
    this.db.run(
      'UPDATE mcp_connections SET session_id = ?, last_event_id = ?, updated_at = ? WHERE id = ?;',
      [sessionId ?? existing.sessionId ?? null, lastEventId ?? existing.lastEventId ?? null, Date.now(), existing.id],
    );
  }

  toServerConfig(conn: StoredMcpConnection): McpServerConfig {
    const headers: Record<string, string> = conn.secrets.headers ? { ...conn.secrets.headers } : {};
    if (conn.authMode === 'bearer' && conn.secrets.bearerToken) {
      headers.Authorization = `Bearer ${conn.secrets.bearerToken}`;
    }
    return {
      id: conn.id, name: conn.name, presetId: conn.presetId, source: 'owner',
      enabled: conn.enabled, transport: conn.transport, brandId: conn.brandId,
      timeoutMs: conn.timeoutMs, connectTimeoutMs: conn.connectTimeoutMs,
      defaultRisk: conn.defaultRisk, authMode: conn.authMode, approvalPolicy: conn.approvalPolicy,
      command: conn.command, args: conn.args, env: conn.secrets.env, cwd: conn.cwd,
      url: conn.url, headers: Object.keys(headers).length > 0 ? headers : undefined,
      tools: conn.toolPolicies,
      connectorConfig: isStringRecord(conn.secrets.connectorConfig) ? conn.secrets.connectorConfig : undefined,
      sessionId: conn.sessionId, lastEventId: conn.lastEventId,
    };
  }

  toSafeSummary(conn: StoredMcpConnection): SafeMcpConnectionSummary {
    const oauth = this.db.query<{ has_tokens: number }, [string]>(
      'SELECT CASE WHEN sealed_tokens IS NOT NULL THEN 1 ELSE 0 END AS has_tokens FROM mcp_oauth_state WHERE server_id = ?;',
    ).get(conn.id);
    return {
      id: conn.id, name: conn.name, presetId: conn.presetId, transport: conn.transport,
      enabled: conn.enabled, brandId: conn.brandId, url: conn.url, command: conn.command,
      args: conn.args, cwd: conn.cwd, authMode: conn.authMode, approvalPolicy: conn.approvalPolicy,
      defaultRisk: conn.defaultRisk, timeoutMs: conn.timeoutMs, connectTimeoutMs: conn.connectTimeoutMs,
      toolPolicies: conn.toolPolicies, hasSecrets: conn.hasSecrets, secretKeys: conn.secretKeys,
      maskedConfig: buildMaskedConfig({ url: conn.url, command: conn.command, args: conn.args, secrets: conn.secrets }),
      hasOAuthTokens: oauth?.has_tokens === 1, createdAt: conn.createdAt, updatedAt: conn.updatedAt,
    };
  }

  getOAuthState(serverId: string): StoredMcpOAuthState | undefined {
    const row = this.db.query<RawOAuthRow, [string]>(
      'SELECT * FROM mcp_oauth_state WHERE server_id = ? LIMIT 1;',
    ).get(serverId);
    if (!row) return undefined;
    const rawClientInfo = row.sealed_client_info
      ? openSecretJson(this.secretBox, `${serverId}:oauth_client`, row.sealed_client_info)
      : undefined;
    const rawTokens = row.sealed_tokens
      ? openSecretJson(this.secretBox, `${serverId}:oauth_tokens`, row.sealed_tokens)
      : undefined;
    const rawVerifier = row.sealed_verifier
      ? openSecretJson(this.secretBox, `${serverId}:oauth_verifier`, row.sealed_verifier)
      : undefined;
    return {
      serverId: row.server_id,
      expectedIssuer: row.expected_issuer ?? undefined,
      clientInfo: isRecord(rawClientInfo) ? rawClientInfo : undefined,
      tokens: isRecord(rawTokens) ? rawTokens : undefined,
      codeVerifier: typeof rawVerifier === 'string' ? rawVerifier : undefined,
      pendingState: row.pending_state ?? undefined,
      pendingAuthUrl: row.pending_auth_url ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  findServerIdByOAuthState(state: string): string | undefined {
    if (!state.trim()) return undefined;
    return this.db.query<{ server_id: string }, [string]>(
      'SELECT server_id FROM mcp_oauth_state WHERE pending_state = ? LIMIT 1;',
    ).get(state)?.server_id;
  }

  saveOAuthState(
    serverId: string,
    patch: {
      expectedIssuer?: string | null;
      clientInfo?: Record<string, unknown> | null;
      tokens?: Record<string, unknown> | null;
      codeVerifier?: string | null;
      pendingState?: string | null;
      pendingAuthUrl?: string | null;
    },
  ): void {
    const existing = this.db.query<RawOAuthRow, [string]>(
      'SELECT * FROM mcp_oauth_state WHERE server_id = ? LIMIT 1;',
    ).get(serverId);
    const sealSlot = (slot: string, value: unknown) => sealSecretJson(this.secretBox, `${serverId}:${slot}`, value);
    this.db.run(
      `INSERT INTO mcp_oauth_state (
        server_id, expected_issuer, sealed_client_info, sealed_tokens,
        sealed_verifier, pending_state, pending_auth_url, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id) DO UPDATE SET
        expected_issuer = excluded.expected_issuer,
        sealed_client_info = excluded.sealed_client_info,
        sealed_tokens = excluded.sealed_tokens,
        sealed_verifier = excluded.sealed_verifier,
        pending_state = excluded.pending_state,
        pending_auth_url = excluded.pending_auth_url,
        updated_at = excluded.updated_at;`,
      [
        serverId,
        patch.expectedIssuer === undefined ? (existing?.expected_issuer ?? null) : patch.expectedIssuer,
        patch.clientInfo === undefined ? (existing?.sealed_client_info ?? null) : patch.clientInfo === null ? null : sealSlot('oauth_client', patch.clientInfo),
        patch.tokens === undefined ? (existing?.sealed_tokens ?? null) : patch.tokens === null ? null : sealSlot('oauth_tokens', patch.tokens),
        patch.codeVerifier === undefined ? (existing?.sealed_verifier ?? null) : patch.codeVerifier === null ? null : sealSlot('oauth_verifier', patch.codeVerifier),
        patch.pendingState === undefined ? (existing?.pending_state ?? null) : patch.pendingState,
        patch.pendingAuthUrl === undefined ? (existing?.pending_auth_url ?? null) : patch.pendingAuthUrl,
        Date.now(),
      ],
    );
  }

  clearOAuthState(serverId: string): void {
    this.db.run('DELETE FROM mcp_oauth_state WHERE server_id = ?;', [serverId]);
  }

  getChatToolOverrides(chatId: string): McpChatToolOverride[] {
    const row = this.db.query<{ forced_tools_json: string }, [string]>(
      'SELECT forced_tools_json FROM mcp_chat_tool_overrides WHERE chat_id = ? LIMIT 1;',
    ).get(chatId);
    if (!row) return [];
    const parsed = parseJsonUnknown(row.forced_tools_json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is McpChatToolOverride =>
      isRecord(item)
      && typeof item.namespacedName === 'string'
      && item.namespacedName.trim().length > 0
      && (item.mode === 'once' || item.mode === 'always' || item.mode === 'prefer'),
    );
  }

  setChatToolOverrides(chatId: string, overrides: McpChatToolOverride[]): McpChatToolOverride[] {
    const clean: McpChatToolOverride[] = [];
    for (const item of overrides) {
      if (clean.length >= 20) break;
      const namespacedName = item.namespacedName.trim();
      if (!namespacedName) continue;
      const entry: McpChatToolOverride = { namespacedName, mode: item.mode, armId: item.armId ?? randomUUID() };
      const trimmedNote = item.note?.trim();
      if (trimmedNote) entry.note = trimmedNote.slice(0, 300);
      clean.push(entry);
    }
    if (clean.length === 0) {
      this.db.run('DELETE FROM mcp_chat_tool_overrides WHERE chat_id = ?;', [chatId]);
      return [];
    }
    this.db.run(
      `INSERT INTO mcp_chat_tool_overrides (chat_id, forced_tools_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         forced_tools_json = excluded.forced_tools_json,
         updated_at = excluded.updated_at;`,
      [chatId, JSON.stringify(clean), Date.now()],
    );
    return clean;
  }

  /**
   * Remove the `once` overrides whose tools ran. With armIds (the turn's snapshot), only the exact
   * armed instance goes: an override the owner removed and armed again meanwhile stays.
   */
  consumeOnceToolOverrides(
    chatId: string, executedToolNames: readonly string[], armIds?: ReadonlyMap<string, string | undefined>,
  ): McpChatToolOverride[] {
    if (executedToolNames.length === 0) return this.getChatToolOverrides(chatId);
    const executed = new Set(executedToolNames);
    const used = (item: McpChatToolOverride): boolean => item.mode === 'once' && executed.has(item.namespacedName)
      && (!armIds?.has(item.namespacedName) || armIds.get(item.namespacedName) === item.armId);
    return this.editChatToolOverrides(chatId, (current) => current.filter((item) => !used(item)));
  }

  /**
   * Change one chat's overrides against the stored list, inside one transaction, so the owner's
   * edit and the agent consuming a `once` override never overwrite each other with a stale copy.
   */
  editChatToolOverrides(
    chatId: string, change: (current: McpChatToolOverride[]) => McpChatToolOverride[],
  ): McpChatToolOverride[] {
    let saved: McpChatToolOverride[] = [];
    this.db.transaction(() => {
      const current = this.getChatToolOverrides(chatId);
      const next = change(current);
      saved = next.length === current.length && next.every((item, index) => item === current[index])
        ? current
        : this.setChatToolOverrides(chatId, next);
    }).immediate();
    return saved;
  }
}
