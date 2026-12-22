import { describe, expect, test } from 'bun:test';
import { aggregateTokenUsage, AiUsageLedger } from '../src/ai/usage-ledger';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { createFakeLlmProvider } from '../src/ai/providers/fake-provider';
import { userTextMessage, type LlmGenerateResult } from '../src/ai/providers/llm-provider';
import { MemoryStore } from '../src/domain/memory-store';
import type { ChatMessage } from '../src/domain/types';
import { executeLlmToolLoop } from '../src/mcp/llm-tool-adapter';
import type { DiscoveredMcpTool } from '../src/mcp/client-manager';
import { PromptVersionStore } from '../src/prompts/prompt-versions';
import { SSEBroadcaster } from '../src/server/sse';
import { createApiServer } from '../src/server/api';

/**
 * #459 remainder (2): real provider token counts on per-turn usage-ledger
 * entries. Counts come from the LlmProvider seam (#258/#603); a provider
 * that does not report usage yields an honest unknown, never a fabricated
 * zero, and cost is only computed from fully reported counts.
 */

describe('#459 token counts: ledger records reported, partial and unknown usage honestly', () => {
  test('reported counts price the entry; provider-reported zeros stay reported', () => {
    const ledger = new AiUsageLedger();
    const priced = ledger.record({
      accountId: 'a', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: 1_000_000, completionTokens: 1_000_000,
    });
    expect(priced.tokenUsage).toBe('reported');
    expect(priced.costMicroUsd).toBe(750_000);

    const zeros = ledger.record({
      accountId: 'a', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: 0, completionTokens: 0,
    });
    expect(zeros.tokenUsage).toBe('reported');
    expect(zeros.promptTokens).toBe(0);
    expect(zeros.costMicroUsd).toBe(0);
    expect(ledger.summary('a').unknownUsageRequests).toBe(0);
  });

  test('unreported counts are null with no fabricated cost, and the summary names them', () => {
    const ledger = new AiUsageLedger();
    const unknown = ledger.record({
      accountId: 'a', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: null, completionTokens: null,
    });
    expect(unknown.tokenUsage).toBe('unknown');
    expect(unknown.promptTokens).toBeNull();
    expect(unknown.completionTokens).toBeNull();
    expect(unknown.costMicroUsd).toBe(0);

    const partial = ledger.record({
      accountId: 'a', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: 500, completionTokens: null,
    });
    expect(partial.tokenUsage).toBe('partial');
    expect(partial.costMicroUsd).toBe(0);

    const summary = ledger.summary('a');
    expect(summary.totalRequests).toBe(2);
    expect(summary.totalPromptTokens).toBe(500);
    expect(summary.totalCompletionTokens).toBe(0);
    expect(summary.unknownUsageRequests).toBe(1);
    expect(summary.partialUsageRequests).toBe(1);
    expect(summary.byModel['gemini-2.5-flash']?.unknownUsageRequests).toBe(2);
  });

  test('non-finite and negative counts are treated as unreported, not clamped into fiction', () => {
    const ledger = new AiUsageLedger();
    const rec = ledger.record({
      accountId: 'a', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: Number.NaN, completionTokens: -5,
    });
    expect(rec.promptTokens).toBeNull();
    expect(rec.completionTokens).toBeNull();
    expect(rec.tokenUsage).toBe('unknown');
  });
});

describe('#459 token counts: per-turn aggregation across model calls', () => {
  test('sums every call when all report usage', () => {
    expect(aggregateTokenUsage([
      { promptTokens: 10, candidatesTokens: 5 },
      { promptTokens: 20, candidatesTokens: 7 },
    ])).toEqual({ promptTokens: 30, completionTokens: 12, modelCalls: 2 });
  });

  test('a call without usage makes that field unknown instead of understating the turn', () => {
    expect(aggregateTokenUsage([
      { promptTokens: 10, candidatesTokens: 5 },
      undefined,
    ])).toEqual({ promptTokens: null, completionTokens: null, modelCalls: 2 });
    expect(aggregateTokenUsage([
      { promptTokens: 10, candidatesTokens: 5 },
      { promptTokens: 20 },
    ])).toEqual({ promptTokens: 30, completionTokens: null, modelCalls: 2 });
  });

  test('no model calls and invalid values aggregate to unknown', () => {
    expect(aggregateTokenUsage([])).toEqual({ promptTokens: null, completionTokens: null, modelCalls: 0 });
    expect(aggregateTokenUsage([{ promptTokens: Number.NaN, candidatesTokens: -1 }]))
      .toEqual({ promptTokens: null, completionTokens: null, modelCalls: 1 });
  });
});

const readTool: DiscoveredMcpTool = {
  namespacedName: 'srv__lookup',
  serverName: 'srv',
  rawToolName: 'lookup',
  description: 'Look something up',
  inputSchema: { type: 'object', properties: {} },
  risk: 'readOnly',
  requiresHumanApproval: false,
  trust: 'official',
  tier: 2,
};

function scriptedProvider(results: LlmGenerateResult[]) {
  let call = 0;
  return createFakeLlmProvider(async () => results[Math.min(call++, results.length - 1)] ?? { text: '', toolCalls: [] });
}

describe('#459 token counts: the tool loop surfaces aggregated usage', () => {
  test('completed loop sums usage across iterations', async () => {
    const result = await executeLlmToolLoop({
      provider: scriptedProvider([
        { text: '', toolCalls: [{ name: 'srv__lookup', args: {} }], usage: { promptTokens: 10, candidatesTokens: 5 } },
        { text: 'done', toolCalls: [], usage: { promptTokens: 20, candidatesTokens: 7 } },
      ]),
      mcpManager: { callTool: async () => ({ ok: true, durationMs: 1, content: 'ok' }) },
      tools: [readTool],
      messages: [userTextMessage('status?')],
      agentMode: 'autopilot',
    });
    expect(result.status).toBe('completed');
    expect(result.usage).toEqual({ promptTokens: 30, completionTokens: 12, modelCalls: 2 });
  });

  test('a provider that stops reporting usage yields unknown fields, and blocked loops still carry usage', async () => {
    const partial = await executeLlmToolLoop({
      provider: scriptedProvider([
        { text: '', toolCalls: [{ name: 'srv__lookup', args: {} }], usage: { promptTokens: 10, candidatesTokens: 5 } },
        { text: 'done', toolCalls: [] },
      ]),
      mcpManager: { callTool: async () => ({ ok: true, durationMs: 1, content: 'ok' }) },
      tools: [readTool],
      messages: [userTextMessage('status?')],
      agentMode: 'autopilot',
    });
    expect(partial.usage).toEqual({ promptTokens: null, completionTokens: null, modelCalls: 2 });

    const blocked = await executeLlmToolLoop({
      provider: scriptedProvider([
        { text: '', toolCalls: [{ name: 'srv__lookup', args: {} }], usage: { promptTokens: 3, candidatesTokens: 2 } },
      ]),
      mcpManager: { callTool: async () => ({ ok: true, durationMs: 1, content: 'ok' }) },
      tools: [{ ...readTool, risk: 'mutating', requiresHumanApproval: true }],
      messages: [userTextMessage('change it')],
      agentMode: 'human',
    });
    expect(blocked.status).toBe('blocked_human');
    expect(blocked.usage).toEqual({ promptTokens: 3, completionTokens: 2, modelCalls: 1 });
  });
});

const SCOPE = 'brand-token-counts';
const message: ChatMessage = {
  id: 'm-usage-1', chatId: '201000000004@s.whatsapp.net', sender: '201000000004',
  text: 'hello', timestamp: Date.now(), isFromMe: false, type: 'text',
};

function moderatorHarness(handler: (call: number) => Promise<LlmGenerateResult>) {
  const memory = new MemoryStore({ dataDir: ':memory:' });
  const versions = new PromptVersionStore({ dbPath: ':memory:' });
  const ledger = new AiUsageLedger();
  let call = 0;
  const agent = new ModeratorAgent(
    createFakeLlmProvider(async () => handler(call++)),
    memory,
    { brandId: SCOPE, promptVersions: versions, usageLedger: ledger },
  );
  memory.setChatMode(message.chatId, 'copilot');
  return { memory, versions, ledger, agent };
}

function decision(replyText: string, usage?: LlmGenerateResult['usage']): LlmGenerateResult {
  return {
    text: JSON.stringify({ action: 'draft', intent: 'greeting', replyText, reasoning: 'ok', confidence: 0.9 }),
    toolCalls: [],
    ...(usage ? { usage } : {}),
  };
}

describe('#459 token counts: moderator turns land real counts on the ledger', () => {
  test('a turn with provider usage records counts and priced cost under the active model', async () => {
    const { memory, versions, ledger, agent } = moderatorHarness(async () =>
      decision('hi', { promptTokens: 120, candidatesTokens: 30 }));
    try {
      await agent.processInboundMessage(message, {});
      const entries = ledger.listRecent(5);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.promptTokens).toBe(120);
      expect(entries[0]?.completionTokens).toBe(30);
      expect(entries[0]?.tokenUsage).toBe('reported');
      expect(entries[0]?.provider).toBe('fake');
      expect(entries[0]?.costMicroUsd).toBe(ledger.calculateMicroUsd(entries[0]?.model ?? '', 120, 30));
      expect(entries[0]?.costMicroUsd).toBeGreaterThan(0);
    } finally {
      versions.close();
      memory.close();
    }
  });

  test('a provider without usage records an honest unknown, never zero', async () => {
    const { memory, versions, ledger, agent } = moderatorHarness(async () => decision('hi'));
    try {
      await agent.processInboundMessage(message, {});
      const entries = ledger.listRecent(5);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.promptTokens).toBeNull();
      expect(entries[0]?.completionTokens).toBeNull();
      expect(entries[0]?.tokenUsage).toBe('unknown');
      expect(entries[0]?.costMicroUsd).toBe(0);
      expect(ledger.summary(SCOPE).unknownUsageRequests).toBe(1);
    } finally {
      versions.close();
      memory.close();
    }
  });

  test('a budget-retry turn aggregates usage from both model calls', async () => {
    const longReply = Array.from({ length: 120 }, () => 'word').join(' ');
    const { memory, versions, ledger, agent } = moderatorHarness(async (call) =>
      call === 0
        ? decision(longReply, { promptTokens: 100, candidatesTokens: 80 })
        : decision('short', { promptTokens: 110, candidatesTokens: 4 }));
    try {
      await agent.processInboundMessage(message, {});
      const entries = ledger.listRecent(5);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.promptTokens).toBe(210);
      expect(entries[0]?.completionTokens).toBe(84);
      expect(entries[0]?.tokenUsage).toBe('reported');
    } finally {
      versions.close();
      memory.close();
    }
  });

  test('a failed generation still records the turn as unknown usage', async () => {
    const { memory, versions, ledger, agent } = moderatorHarness(async () => {
      throw new Error('provider down');
    });
    try {
      const result = await agent.processInboundMessage(message, {});
      expect(result.decision.action).toBe('human');
      const entries = ledger.listRecent(5);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.tokenUsage).toBe('unknown');
      expect(entries[0]?.promptHash).toBeTruthy();
    } finally {
      versions.close();
      memory.close();
    }
  });
});

describe('#459 token counts: read paths surface counts and unknowns', () => {
  test('GET /api/ai/usage carries per-entry counts and unknown tallies', async () => {
    const memory = new MemoryStore({ dataDir: ':memory:' });
    const ledger = new AiUsageLedger();
    ledger.record({
      accountId: 'acct', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: 1000, completionTokens: 500,
    });
    ledger.record({
      accountId: 'acct', provider: 'gemini', model: 'gemini-2.5-flash',
      promptTokens: null, completionTokens: null,
    });
    const app = createApiServer({
      memoryStore: memory,
      moderatorAgent: new ModeratorAgent(createFakeLlmProvider(async () => decision('hi')), memory),
      sse: new SSEBroadcaster(),
      usageLedger: ledger,
    });
    try {
      const res = await app.request('/api/ai/usage?accountId=acct');
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      const root = typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body)) : {};
      const summary = typeof root.summary === 'object' && root.summary !== null
        ? Object.fromEntries(Object.entries(root.summary)) : {};
      expect(summary.totalPromptTokens).toBe(1000);
      expect(summary.unknownUsageRequests).toBe(1);
      const recent = Array.isArray(root.recent) ? root.recent : [];
      const first = typeof recent[0] === 'object' && recent[0] !== null
        ? Object.fromEntries(Object.entries(recent[0])) : {};
      expect(first.tokenUsage).toBe('unknown');
      expect(first.promptTokens).toBeNull();
    } finally {
      memory.close();
    }
  });
});
