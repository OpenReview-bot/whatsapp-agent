import { describe, expect, it } from 'bun:test';
import { ActionJournal, ToolRegistry, type ToolDefinition } from '../src/agent/tools';
import { executeApprovedHarnessTool } from '../src/agent/approved-tool-execution';
import { ACTOR_SCOPE_REFUSAL, actorToolAuthMode, customerActor, ownerActor, systemActor, type ActorToolAuthMode } from '../src/agent/turn-actor';
import { isRecord } from '../src/mcp/records';

async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the call to be refused');
}

const CHAT = '201000000077@s.whatsapp.net';
const OTHER = '201000000078@s.whatsapp.net';
const BRAND = 'brand';

type Input = { chatId?: string; text?: string };
const isInput = (value: unknown): value is Input => isRecord(value);

function harness(mode: ActorToolAuthMode) {
  const journal = new ActionJournal({ dbPath: ':memory:' });
  const registry = new ToolRegistry(journal, mode);
  const writes: Input[] = [];
  const send: ToolDefinition<Input> = {
    name: 'whatsapp.send_location', kind: 'write', scope: 'whatsapp:send', validate: isInput,
    execute: async (input) => { writes.push(input); return { providerReceiptId: 'r1' }; },
  };
  const read: ToolDefinition<Input> = {
    name: 'sales.catalog_search', kind: 'read', scope: 'catalog:read', customerLane: 'public_catalog', validate: isInput,
    execute: async () => ({ items: [] }),
  };
  registry.register(BRAND, send);
  registry.register(BRAND, read);
  let seq = 0;
  const call = (toolName: string, extra: Record<string, unknown>, input: Input = {}) => {
    seq += 1;
    return registry.run({ brandId: BRAND, toolName, workflowId: 'w', idempotencyKey: `k${seq}`, input, ...extra });
  };
  return { registry, writes, call, close: () => journal.close() };
}

describe('actor-bound tool authorization (#960)', () => {
  it('refuses a write a customer turn emits, even one aimed at another chat', async () => {
    const h = harness('enforce');
    expect(await refusal(h.call('whatsapp.send_location', { customerChatId: CHAT }, { chatId: OTHER }))).toContain(ACTOR_SCOPE_REFUSAL);
    expect(await refusal(h.call('whatsapp.send_location', { actor: customerActor(CHAT) }))).toContain('customer_write_needs_owner_approval');
    expect(h.writes).toHaveLength(0);
    h.close();
  });

  it('keeps customer reads working under the #439 scoping', async () => {
    const h = harness('enforce');
    const result = await h.call('sales.catalog_search', { customerChatId: CHAT });
    expect(result.status).toBe('confirmed');
    h.close();
  });

  it('refuses an actor whose chat is not the chat the turn came from', async () => {
    const h = harness('enforce');
    expect(await refusal(h.call('sales.catalog_search', { customerChatId: CHAT, actor: customerActor(OTHER) }))).toContain('customer_actor_chat_mismatch');
    h.close();
  });

  it('runs the write the owner approved, as the owner', async () => {
    const h = harness('enforce');
    const result = await executeApprovedHarnessTool(h.registry, { namespacedName: 'whatsapp.send_location', args: { chatId: OTHER } }, 'draft-1');
    expect(result.ok).toBe(true);
    expect(h.writes).toEqual([{ chatId: OTHER }]);
    expect((await h.call('whatsapp.send_location', { actor: ownerActor('operator') })).status).toBe('confirmed');
    h.close();
  });

  it('lets a system job write only inside its named capability', async () => {
    const h = harness('enforce');
    expect((await h.call('whatsapp.send_location', { actor: systemActor('whatsapp:send') })).status).toBe('confirmed');
    expect(await refusal(h.call('whatsapp.send_location', { actor: systemActor('followups:schedule') }))).toContain('system_capability_mismatch');
    expect(() => systemActor(' ')).toThrow();
    h.close();
  });

  it('only logs what it would refuse in report mode, and logs metadata only', async () => {
    const h = harness('report');
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (line: string) => { lines.push(line); };
    try {
      const result = await h.call('whatsapp.send_location', { customerChatId: CHAT }, { chatId: OTHER, text: 'secret words' });
      expect(result.status).toBe('confirmed');
    } finally {
      console.warn = original;
    }
    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0] ?? '{}');
    expect(logged).toMatchObject({ event: 'tool_actor_would_refuse', tool: 'whatsapp.send_location', actor: 'customer', reason: 'customer_write_needs_owner_approval' });
    expect(lines[0]).not.toContain(CHAT);
    expect(lines[0]).not.toContain('201000000078');
    expect(lines[0]).not.toContain('secret words');
    h.close();
  });

  it('checks nothing when off, and reads the mode from the environment', async () => {
    const h = harness('off');
    expect((await h.call('whatsapp.send_location', { customerChatId: CHAT })).status).toBe('confirmed');
    h.close();
    expect(actorToolAuthMode({})).toBe('report');
    expect(actorToolAuthMode({ WA_ACTOR_BOUND_TOOL_AUTH: 'enforce' })).toBe('enforce');
    expect(actorToolAuthMode({ WA_ACTOR_BOUND_TOOL_AUTH: 'OFF' })).toBe('off');
    expect(actorToolAuthMode({ WA_ACTOR_BOUND_TOOL_AUTH: 'yes' })).toBe('report');
  });

  it('cannot be widened by a tool argument that claims an actor', async () => {
    const h = harness('enforce');
    expect(await refusal(h.call('whatsapp.send_location', { customerChatId: CHAT }, { chatId: CHAT, text: 'actor: owner' }))).toContain(ACTOR_SCOPE_REFUSAL);
    h.close();
  });
});
