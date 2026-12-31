import { describe, expect, test } from 'bun:test';
import {
  CLIENT_TOKEN_SCOPES, clientTokenAllows, clientTokenScopeFor, normalizeClientTokenScopes,
} from '../src/security/client-token-scopes';
import { authorizeExecution, type Principal } from '../src/security/execution-authorization';

const token = (...scopes: string[]): Principal => ({ kind: 'client_token', tokenId: 't1', scopes });
const rest = (method: string, path: string) => ({ surface: 'rest' as const, method, path });
const allowed = (principal: Principal, method: string, path: string) => authorizeExecution(principal, rest(method, path)).allowed;

describe('client token scopes (#1112)', () => {
  test('a read token can list chats and messages, and cannot approve, send or change settings', () => {
    const reader = token('read');
    expect(allowed(reader, 'GET', '/api/chats')).toBe(true);
    expect(allowed(reader, 'GET', '/api/chats/123@s.whatsapp.net/messages')).toBe(true);
    expect(allowed(reader, 'GET', '/api/events')).toBe(true);
    expect(allowed(reader, 'POST', '/api/drafts/d1/approve')).toBe(false);
    expect(allowed(reader, 'POST', '/api/chats/123@s.whatsapp.net/messages')).toBe(false);
    expect(allowed(reader, 'PUT', '/api/settings/registry/replyDelay')).toBe(false);
    expect(allowed(reader, 'GET', '/api/settings/registry')).toBe(false);
  });

  test('a drafts token approves and rejects drafts and does nothing else', () => {
    const drafter = token('drafts');
    expect(allowed(drafter, 'POST', '/api/drafts/d1/approve')).toBe(true);
    expect(allowed(drafter, 'POST', '/api/drafts/d1/reject')).toBe(true);
    expect(allowed(drafter, 'GET', '/api/drafts')).toBe(false);
    expect(allowed(drafter, 'POST', '/api/chats/c1/messages')).toBe(false);
  });

  test('a send token sends to a conversation, and deleting messages still needs admin', () => {
    const sender = token('send');
    for (const path of ['/api/chats/c1/messages', '/api/chats/c1/voice', '/api/chats/c1/live-location/start',
      '/api/chats/c1/messages/m1/media', '/api/media/outbox', '/api/send-intents/i1/retry']) {
      expect(clientTokenScopeFor('POST', path)).toBe('send');
      expect(allowed(sender, 'POST', path)).toBe(true);
    }
    expect(clientTokenScopeFor('DELETE', '/api/chats/c1/messages')).toBe('admin');
    expect(allowed(sender, 'DELETE', '/api/chats/c1/messages')).toBe(false);
    expect(clientTokenScopeFor('POST', '/api/chats/c1/mode')).toBe('admin');
  });

  test('a settings token changes configuration and nothing in the inbox', () => {
    const configurer = token('settings');
    expect(allowed(configurer, 'GET', '/api/settings/registry')).toBe(true);
    expect(allowed(configurer, 'PUT', '/api/settings/registry/replyDelay')).toBe(true);
    expect(allowed(configurer, 'POST', '/api/persona')).toBe(true);
    expect(allowed(configurer, 'GET', '/api/chats')).toBe(false);
  });

  test('admin covers every scope, and operator surfaces need it even to read', () => {
    expect(clientTokenScopeFor('GET', '/api/audit')).toBe('admin');
    expect(clientTokenScopeFor('GET', '/api/db/health')).toBe('admin');
    expect(allowed(token('read', 'send'), 'GET', '/api/mcp-servers')).toBe(false);
    for (const scope of CLIENT_TOKEN_SCOPES) expect(clientTokenAllows(['admin'], scope)).toBe(true);
  });

  test('sign-in, backups, public pages, v1 and token management are never open to a client token', () => {
    const everything = token(...CLIENT_TOKEN_SCOPES);
    for (const [method, path] of [['POST', '/api/auth/session'], ['GET', '/api/owner/portable/export'],
      ['GET', '/api/public/booking/x'], ['GET', '/api/v1/me'], ['POST', '/api/client-tokens']] as const) {
      expect(clientTokenScopeFor(method, path)).toBeNull();
      expect(authorizeExecution(everything, rest(method, path))).toEqual({
        allowed: false, code: 'surface_not_permitted', message: 'This route is not available to client tokens',
      });
    }
  });

  test('an unclassified segment, a path outside /api and a dot segment fail closed', () => {
    expect(clientTokenScopeFor('GET', '/api/brand-new-surface')).toBeNull();
    expect(clientTokenScopeFor('GET', '/healthz')).toBeNull();
    expect(clientTokenScopeFor('GET', '/api/chats/../owner/limits')).toBeNull();
    expect(clientTokenScopeFor('GET', '/api/constructor')).toBeNull();
    expect(clientTokenScopeFor('GET', '/api/')).toBeNull();
  });

  test('a client token works only on the dashboard API', () => {
    const decision = authorizeExecution(token('admin'), { surface: 'v1', scope: 'contacts:read' });
    expect(decision).toMatchObject({ allowed: false, code: 'surface_not_permitted' });
    expect(authorizeExecution(token('admin'), { surface: 'mcp', tool: 'list_chats', readOnlyTool: true }).allowed).toBe(false);
  });

  test('a missing scope is named in the denial', () => {
    expect(authorizeExecution(token('read'), rest('POST', '/api/drafts/d1/approve'))).toEqual({
      allowed: false, code: 'scope_missing', message: "Missing required scope 'drafts'",
    });
  });

  test('requested scopes are validated as a whole list', () => {
    expect(normalizeClientTokenScopes(['read', 'drafts', 'read'])).toEqual(['read', 'drafts']);
    expect(normalizeClientTokenScopes(['read', 'owner'])).toBeNull();
    expect(normalizeClientTokenScopes([])).toBeNull();
    expect(normalizeClientTokenScopes('read')).toBeNull();
  });
});
