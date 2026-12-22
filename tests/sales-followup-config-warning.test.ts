import { describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { createCapabilities } from '../src/agent/capabilities-api';
import { GeminiClient } from '../src/ai/gemini-client';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { MemoryStore } from '../src/domain/memory-store';
import { isRecord } from '../src/mcp/records';
import type { McpToolContext } from '../src/mcp/tool-registry';
import { salesTools } from '../src/mcp/tools/sales';
import { SendIntentService } from '../src/domain/send-intent-service';
import { WhatsAppSocketClient } from '../src/transport/whatsapp-socket';
import { InvalidSalesConfigError, SalesCatalogStore, SalesPipelineStore } from '../src/sales';
import { resolveFollowUpConfigWarning } from '../src/sales/followup-config-warning';
import { registerSalesRoutes } from '../src/sales/sales-routes';
import { testDataDir } from './helpers/test-data-dir';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value');
  return value;
}

function captureWarningLines(run: () => void): string[] {
  const lines: string[] = [];
  const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    run();
  } finally {
    warn.mockRestore();
  }
  return lines;
}

function warningEvents(lines: string[]): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed) && typeof parsed.event === 'string' && parsed.event.startsWith('sales_followup_config_warning_')) {
      events.push(parsed);
    }
  }
  return events;
}

describe('#509 follow-up config warning resolver', () => {
  test('disabled agent never warns, whatever the template holds', () => {
    expect(resolveFollowUpConfigWarning({ enabled: false, followUpTemplate: '' })).toBeNull();
    expect(resolveFollowUpConfigWarning({ enabled: false, followUpTemplate: 'Bad Name!' })).toBeNull();
    expect(resolveFollowUpConfigWarning({ enabled: false, followUpTemplate: 'sales_followup' })).toBeNull();
  });

  test('enabled with a valid Meta template name does not warn', () => {
    expect(resolveFollowUpConfigWarning({ enabled: true, followUpTemplate: 'sales_followup' })).toBeNull();
    expect(resolveFollowUpConfigWarning({ enabled: true, followUpTemplate: 'a' })).toBeNull();
    expect(resolveFollowUpConfigWarning({ enabled: true, followUpTemplate: 'follow_up_2' })).toBeNull();
  });

  test('enabled with an empty or whitespace template warns missing_template', () => {
    for (const followUpTemplate of ['', '   ', '\t\n']) {
      const warning = resolveFollowUpConfigWarning({ enabled: true, followUpTemplate });
      expect(warning?.code).toBe('missing_template');
      expect(warning?.reason).toBe('no_followup_template');
      expect(warning?.field).toBe('followUpTemplate');
      expect(warning?.message).toContain('no follow-up template is configured');
    }
  });

  test('enabled with a non-Meta template name warns invalid_template with the reason', () => {
    for (const followUpTemplate of ['Bad Name!', '9lives', 'UPPER', 'has-dash', 'has space']) {
      const warning = resolveFollowUpConfigWarning({ enabled: true, followUpTemplate });
      expect(warning?.code).toBe('invalid_template');
      expect(warning?.reason).toBe('invalid_followup_template');
      expect(warning?.field).toBe('followUpTemplate');
      expect(warning?.message).toContain('not a valid Meta template name');
    }
  });
});

describe('#509 follow-up config warning store view and log transitions', () => {
  test('default config (disabled, empty template) carries no warning', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      expect(pipeline.getConfigView('brand-a').followUpConfigWarning).toBeNull();
    } finally {
      pipeline.close();
    }
  });

  test('enabling without a template saves and the view carries the warning', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      const view = pipeline.saveConfig('brand-a', { enabled: true });
      expect(view.enabled).toBe(true);
      expect(view.followUpTemplate).toBe('');
      expect(view.followUpConfigWarning?.code).toBe('missing_template');
      expect(pipeline.getConfigView('brand-a').followUpConfigWarning?.code).toBe('missing_template');
      // The stored config itself is unchanged in shape: getConfig stays warning-free.
      expect(pipeline.getConfig('brand-a').followUpTemplate).toBe('');
    } finally {
      pipeline.close();
    }
  });

  test('setting a valid template clears the warning; disabling clears it too', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      pipeline.saveConfig('brand-a', { enabled: true });
      const fixed = pipeline.saveConfig('brand-a', { followUpTemplate: 'sales_followup' });
      expect(fixed.followUpConfigWarning).toBeNull();
      const cleared = pipeline.saveConfig('brand-a', { followUpTemplate: '' });
      expect(cleared.followUpConfigWarning?.code).toBe('missing_template');
      const disabled = pipeline.saveConfig('brand-a', { enabled: false });
      expect(disabled.followUpConfigWarning).toBeNull();
    } finally {
      pipeline.close();
    }
  });

  test('a whitespace-only template saves as unconfigured and warns; an invalid name is still rejected', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      const view = pipeline.saveConfig('brand-a', { enabled: true, followUpTemplate: '   ' });
      expect(view.followUpTemplate).toBe('');
      expect(view.followUpConfigWarning?.code).toBe('missing_template');
      expect(() => pipeline.saveConfig('brand-a', { followUpTemplate: 'Bad Name!' })).toThrow(InvalidSalesConfigError);
      expect(pipeline.getConfig('brand-a').followUpTemplate).toBe('');
    } finally {
      pipeline.close();
    }
  });

  test('warning transitions log raised and cleared exactly once per transition', () => {
    const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
    try {
      const raised = warningEvents(captureWarningLines(() => {
        pipeline.saveConfig('brand-a', { enabled: true });
      }));
      expect(raised).toHaveLength(1);
      expect(raised[0]?.event).toBe('sales_followup_config_warning_raised');
      expect(raised[0]?.code).toBe('missing_template');
      expect(raised[0]?.brand).toBe('brand-a');

      // Re-saving the same warning state logs nothing new.
      const steady = warningEvents(captureWarningLines(() => {
        pipeline.saveConfig('brand-a', { maxDiscountPct: 12 });
      }));
      expect(steady).toHaveLength(0);

      const cleared = warningEvents(captureWarningLines(() => {
        pipeline.saveConfig('brand-a', { followUpTemplate: 'sales_followup' });
      }));
      expect(cleared).toHaveLength(1);
      expect(cleared[0]?.event).toBe('sales_followup_config_warning_cleared');
      expect(cleared[0]?.code).toBe('missing_template');

      // A rejected invalid save neither persists nor logs a transition.
      const rejected = warningEvents(captureWarningLines(() => {
        expect(() => pipeline.saveConfig('brand-a', { followUpTemplate: 'Bad Name!' })).toThrow(InvalidSalesConfigError);
      }));
      expect(rejected).toHaveLength(0);
    } finally {
      pipeline.close();
    }
  });
});

function httpSetup() {
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const app = new Hono();
  registerSalesRoutes(app, { catalog, pipeline });
  return { app, close: () => { catalog.close(); pipeline.close(); } };
}

async function httpConfigOf(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body) || !isRecord(body.config)) throw new Error('Expected config in response');
  return body.config;
}

describe('#509 follow-up config warning HTTP surface', () => {

  test('GET and PUT expose the typed warning field', async () => {
    const { app, close } = httpSetup();
    try {
      const initial = await httpConfigOf(await app.request('/api/brands/brand-a/sales/config'));
      expect(initial.followUpConfigWarning).toBeNull();

      const enabled = await httpConfigOf(await app.request('/api/brands/brand-a/sales/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true })
      }));
      if (!isRecord(enabled.followUpConfigWarning)) throw new Error('Expected warning object');
      expect(enabled.followUpConfigWarning.code).toBe('missing_template');
      expect(enabled.followUpConfigWarning.field).toBe('followUpTemplate');

      const fetched = await httpConfigOf(await app.request('/api/brands/brand-a/sales/config'));
      if (!isRecord(fetched.followUpConfigWarning)) throw new Error('Expected warning object');
      expect(fetched.followUpConfigWarning.code).toBe('missing_template');

      const fixed = await httpConfigOf(await app.request('/api/brands/brand-a/sales/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ followUpTemplate: 'sales_followup' })
      }));
      expect(fixed.followUpConfigWarning).toBeNull();
    } finally {
      close();
    }
  });

  test('PUT with an invalid template name stays a 400', async () => {
    const { app, close } = httpSetup();
    try {
      const response = await app.request('/api/brands/brand-a/sales/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, followUpTemplate: 'Bad Name!' })
      });
      expect(response.status).toBe(400);
    } finally {
      close();
    }
  });
});

function mcpContext(capabilities: ReturnType<typeof createCapabilities>): McpToolContext {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  const moderatorAgent = new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore);
  const sendIntents = new SendIntentService({
    memoryStore,
    sendText: async () => ({ messageId: 'mcp-test' })
  });
  return {
    memoryStore,
    moderatorAgent,
    whatsappClient: new WhatsAppSocketClient(),
    getDelivery: () => sendIntents,
    capabilities
  };
}

function mcpConfigOf(result: unknown): Record<string, unknown> {
  if (!isRecord(result) || !isRecord(result.config)) throw new Error('Expected config in MCP result');
  return result.config;
}

describe('#509 follow-up config warning MCP parity', () => {
  test('get and update return the same warning view as the API', async () => {
    const capabilities = createCapabilities(testDataDir('followup-config-warning'));
    const ctx = mcpContext(capabilities);
    const get = must(salesTools.find((t) => t.name === 'whatsapp_get_sales_config'));
    const update = must(salesTools.find((t) => t.name === 'whatsapp_update_sales_config'));

    const initial = mcpConfigOf(await get.handler({ brandId: 'brand-a' }, ctx));
    expect(initial.followUpConfigWarning).toBeNull();

    const enabled = mcpConfigOf(await update.handler({ brandId: 'brand-a', enabled: true }, ctx));
    if (!isRecord(enabled.followUpConfigWarning)) throw new Error('Expected warning object');
    expect(enabled.followUpConfigWarning.code).toBe('missing_template');

    const fetched = mcpConfigOf(await get.handler({ brandId: 'brand-a' }, ctx));
    if (!isRecord(fetched.followUpConfigWarning)) throw new Error('Expected warning object');
    expect(fetched.followUpConfigWarning.code).toBe('missing_template');

    const fixed = mcpConfigOf(await update.handler({ brandId: 'brand-a', followUpTemplate: 'sales_followup' }, ctx));
    expect(fixed.followUpConfigWarning).toBeNull();

    expect(update.handler({ brandId: 'brand-a', followUpTemplate: 'Bad Name!' }, ctx)).rejects.toThrow();
  });
});
