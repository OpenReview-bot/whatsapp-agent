import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { McpConnectionStore } from '../src/mcp/mcp-connection-store';
import { resolveMcpSecretBox } from '../src/mcp/mcp-secret-box';
import { parseChatToolUpdate } from '../src/server/external-mcp-parsers';

const store = () => new McpConnectionStore(new Database(':memory:'), resolveMcpSecretBox({ env: { WA_MCP_CREDENTIAL_KEY: 'd'.repeat(64) } }));
const CHAT = '201000000001@s.whatsapp.net';

describe('chat tool overrides change one entry at a time', () => {
  test('adding a tool after the agent used a once override does not bring it back', () => {
    const s = store();
    s.setChatToolOverrides(CHAT, [{ namespacedName: 'a__one', mode: 'once' }]);
    s.consumeOnceToolOverrides(CHAT, ['a__one']);
    const saved = s.editChatToolOverrides(CHAT, (current) => [...current, { namespacedName: 'b__two', mode: 'always' }]);
    expect(saved.map((o) => o.namespacedName)).toEqual(['b__two']);
    expect(saved[0]?.armId).toBeString();
  });

  test('consuming a turn snapshot leaves an override the owner armed again meanwhile', () => {
    const s = store();
    s.setChatToolOverrides(CHAT, [{ namespacedName: 'a__one', mode: 'once' }]);
    const snapshot = new Map(s.getChatToolOverrides(CHAT).map((o) => [o.namespacedName, o.armId] as const));
    s.editChatToolOverrides(CHAT, () => []);
    s.editChatToolOverrides(CHAT, () => [{ namespacedName: 'a__one', mode: 'once' }]);
    expect(s.consumeOnceToolOverrides(CHAT, ['a__one'], snapshot).map((o) => o.namespacedName)).toEqual(['a__one']);
    const current = new Map(s.getChatToolOverrides(CHAT).map((o) => [o.namespacedName, o.armId] as const));
    expect(s.consumeOnceToolOverrides(CHAT, ['a__one'], current)).toEqual([]);
  });

  test('the update payload is either one upsert or one removal', () => {
    expect(parseChatToolUpdate({ upsert: { namespacedName: 'a__one', mode: 'once', note: ' hi ' } })).toEqual({ upsert: { namespacedName: 'a__one', mode: 'once', note: 'hi' } });
    expect(parseChatToolUpdate({ remove: 'a__one' })).toEqual({ remove: 'a__one' });
    expect('error' in parseChatToolUpdate({ upsert: { namespacedName: 'a__one', mode: 'once' }, remove: 'b' })).toBe(true);
    expect('error' in parseChatToolUpdate({ upsert: { namespacedName: 'a__one', mode: 'forever' } })).toBe(true);
  });
});
