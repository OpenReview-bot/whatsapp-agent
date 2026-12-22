import { describe, expect, test } from 'bun:test';
import { authorizeExecution, cliPrincipal, dashboardPrincipal, mcpPrincipal, type Principal } from '../src/security/execution-authorization';

// #205 D1 = A: typed principals and one shared execution gate.

const read = { surface: 'mcp' as const, tool: 'whatsapp_list_chats', readOnlyTool: true };
const write = { surface: 'mcp' as const, tool: 'whatsapp_send_message', readOnlyTool: false };
const v1 = { surface: 'v1' as const, scope: 'contacts:read' };

describe('#205 shared execution gate', () => {
  test('the owner may run everything (behavior unchanged on day one)', () => {
    const owner: Principal = { kind: 'owner' };
    for (const request of [read, write, v1]) expect(authorizeExecution(owner, request).allowed).toBe(true);
  });

  test('a standalone read-only MCP process runs read tools only', () => {
    const principal: Principal = { kind: 'mcp_read_only' };
    expect(authorizeExecution(principal, read).allowed).toBe(true);
    expect(authorizeExecution(principal, write)).toMatchObject({ allowed: false, code: 'read_only_principal' });
    expect(authorizeExecution(principal, v1)).toMatchObject({ allowed: false, code: 'surface_not_permitted' });
  });

  test('an attach grant runs exactly its allowlist, writes only when opted in, with honest reasons', () => {
    const readOnly: Principal = { kind: 'scoped_reader', allowedTools: new Set(['whatsapp_list_chats']), write: false };
    expect(authorizeExecution(readOnly, read).allowed).toBe(true);
    expect(authorizeExecution(readOnly, write)).toMatchObject({ allowed: false, code: 'read_only_principal' });
    expect(authorizeExecution(readOnly, { ...read, tool: 'whatsapp_get_messages' })).toMatchObject({ allowed: false, code: 'tool_not_granted' });
    const writer: Principal = { kind: 'scoped_reader', allowedTools: new Set(['whatsapp_send_message']), write: true };
    expect(authorizeExecution(writer, write).allowed).toBe(true);
    expect(authorizeExecution(writer, read)).toMatchObject({ allowed: false, code: 'tool_not_granted' });
  });

  test('an API key runs exactly its scopes on v1 and nothing on MCP', () => {
    const key: Principal = { kind: 'api_key', keyId: 'k1', scopes: ['contacts:read'] };
    expect(authorizeExecution(key, v1).allowed).toBe(true);
    expect(authorizeExecution(key, { surface: 'v1', scope: 'contacts:write' })).toMatchObject({ allowed: false, code: 'scope_missing', message: "Missing required scope 'contacts:write'" });
    expect(authorizeExecution(key, read)).toMatchObject({ allowed: false, code: 'surface_not_permitted' });
  });

  test('the MCP server derives its principal from how it was built', () => {
    expect(mcpPrincipal({})).toEqual({ kind: 'owner' });
    expect(mcpPrincipal({ readOnly: true })).toEqual({ kind: 'mcp_read_only' });
    const allowedTools = new Set(['whatsapp_list_chats']);
    expect(mcpPrincipal({ readOnly: true, allowedTools })).toEqual({ kind: 'scoped_reader', allowedTools, write: false });
    expect(mcpPrincipal({ allowedTools })).toEqual({ kind: 'scoped_reader', allowedTools, write: true });
  });
});

describe('#205 slice 2: the dashboard REST surface', () => {
  const rest = { surface: 'rest', method: 'GET', path: '/api/status' } as const;

  test('allows the verified owner and gives no principal to an unauthenticated caller', () => {
    expect(dashboardPrincipal(false)).toBeUndefined();
    const owner = dashboardPrincipal(true);
    if (!owner) throw new Error('Expected an owner principal');
    expect(authorizeExecution(owner, rest)).toEqual({ allowed: true });
  });

  test('keeps MCP principals and API keys off the dashboard surface', () => {
    for (const principal of [
      { kind: 'mcp_read_only' },
      { kind: 'scoped_reader', allowedTools: new Set(['whatsapp_status']), write: true },
      { kind: 'api_key', keyId: 'k1', scopes: ['contacts:read'] },
    ] as const) {
      expect(authorizeExecution(principal, rest)).toMatchObject({ allowed: false, code: 'surface_not_permitted' });
    }
  });
});

describe('#205 slice 3: the local CLI surface', () => {
  const cli = { surface: 'cli', command: 'contact' } as const;

  test('the data directory owner and root run CLI commands', () => {
    expect(authorizeExecution(cliPrincipal({ processUid: 1001, dataDirUid: 1001 }), cli)).toEqual({ allowed: true });
    expect(authorizeExecution(cliPrincipal({ processUid: 0, dataDirUid: 1001 }), cli)).toEqual({ allowed: true });
  });

  test('missing ownership facts keep the filesystem as the only gate', () => {
    expect(cliPrincipal({ processUid: 1001 })).toEqual({ kind: 'owner' });
    expect(cliPrincipal({ dataDirUid: 1001 })).toEqual({ kind: 'owner' });
  });

  test('another local account is refused with a way forward', () => {
    const other = cliPrincipal({ processUid: 1002, dataDirUid: 1001 });
    expect(other).toEqual({ kind: 'local_non_owner', uid: 1002 });
    expect(authorizeExecution(other, cli)).toMatchObject({ allowed: false, code: 'not_data_owner' });
    expect(authorizeExecution(other, { surface: 'rest', method: 'GET', path: '/api/status' })).toMatchObject({ allowed: false, code: 'not_data_owner' });
  });

  test('keeps MCP principals and API keys off the CLI surface', () => {
    for (const principal of [
      { kind: 'mcp_read_only' },
      { kind: 'scoped_reader', allowedTools: new Set(['whatsapp_status']), write: true },
      { kind: 'api_key', keyId: 'k1', scopes: ['contacts:read'] },
    ] as const) {
      expect(authorizeExecution(principal, cli)).toMatchObject({ allowed: false, code: 'surface_not_permitted' });
    }
  });
});
