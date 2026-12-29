-- Version 41. Owner-managed external MCP connections, OAuth 2.1 state, and
-- per-chat forced tool overrides. Mirrors the SQLite mcp.connections store.
CREATE TABLE IF NOT EXISTS wa_agent.mcp_connections (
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
  approval_policy TEXT NOT NULL DEFAULT 'write_only',
  sealed_secrets TEXT,
  default_risk TEXT NOT NULL DEFAULT 'mutating',
  timeout_ms INTEGER,
  connect_timeout_ms INTEGER,
  tool_policies_json TEXT,
  session_id TEXT,
  last_event_id TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS wa_agent.mcp_oauth_state (
  server_id TEXT PRIMARY KEY,
  expected_issuer TEXT,
  sealed_client_info TEXT,
  sealed_tokens TEXT,
  sealed_verifier TEXT,
  pending_state TEXT,
  pending_auth_url TEXT,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_mcp_oauth_pending_state ON wa_agent.mcp_oauth_state (pending_state);

CREATE TABLE IF NOT EXISTS wa_agent.mcp_chat_tool_overrides (
  chat_id TEXT PRIMARY KEY,
  forced_tools_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
