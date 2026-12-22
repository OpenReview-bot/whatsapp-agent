import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { computeOfferVerdict, scoreValueEquation } from '../../src/founder/verdict';
import { registerFounderRoutes } from '../../src/server/founder-routes';
import { GeminiClient } from '../../src/ai/gemini-client';
import { ModeratorAgent } from '../../src/ai/moderator-agent';
import { MemoryStore } from '../../src/domain/memory-store';
import { createApiServer } from '../../src/server/api';
import { SSEBroadcaster } from '../../src/server/sse';
import { WhatsAppSocketClient } from '../../src/transport/whatsapp-socket';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

describe('computeOfferVerdict & scoreValueEquation', () => {
  test('returns Profitable when all unit economics, capacity, and buy-rate checks pass', () => {
    const verdict = computeOfferVerdict({
      unitEconomics: {
        business: 'Matcha Express',
        unit: 'cup',
        price: 6.5,
        variable: [{ label: 'Ingredients', cost: 1.5 }],
        fixedMonthly: [{ label: 'Rent', cost: 10000 }],
        startup: [{ label: 'Setup', cost: 5000 }],
        capacityPerDay: 300,
        planPerDay: 200,
      },
      panelBuyRate: 0.4,
      panelAnswered: 20,
      minBuyRate: 0.25,
    });

    expect(verdict.verdict).toBe('Profitable');
    expect(verdict.checks.every((c) => c.passed)).toBe(true);
  });

  test('returns Not yet when panel buy rate is below threshold', () => {
    const verdict = computeOfferVerdict({
      unitEconomics: {
        business: 'Matcha Express',
        unit: 'cup',
        price: 6.5,
        variable: [{ label: 'Ingredients', cost: 1.5 }],
        fixedMonthly: [{ label: 'Rent', cost: 10000 }],
        planPerDay: 200,
      },
      panelBuyRate: 0.1,
      panelAnswered: 20,
      minBuyRate: 0.25,
    });

    expect(verdict.verdict).toBe('Not yet');
    expect(verdict.checks.some((c) => !c.passed && c.code === 'panel_buy_rate')).toBe(true);
  });

  test('returns Incomplete when unitEconomics is omitted', () => {
    const verdict = computeOfferVerdict({});
    expect(verdict.verdict).toBe('Incomplete');
  });

  test('scoreValueEquation computes Hormozi-style ratio (outcome * likelihood) / (time * effort)', () => {
    const score = scoreValueEquation({
      dreamOutcome: 9,
      perceivedLikelihood: 8,
      timeToResult: 2,
      effortAndSacrifice: 2,
    });
    expect(score.ratio).toBeCloseTo((9 * 8) / (2 * 2), 4);
  });
});

function createApp() {
  const app = new Hono();
  registerFounderRoutes(app);
  return app;
}

describe('registerFounderRoutes', () => {

  test('POST /api/founder/unit-economics returns analysis and sensitivity', async () => {
    const app = createApp();
    const res = await app.request('/api/founder/unit-economics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        business: 'Test Shop',
        unit: 'order',
        price: 50,
        variable: [{ label: 'COGS', cost: 15 }, { label: 'WhatsApp fee', cost: 0.1 }],
        fixedMonthly: [{ label: 'Ops', cost: 3000 }],
        startup: [{ label: 'Creative', cost: 1000 }],
        planPerDay: 10,
      }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.analysis.contribution).toBeCloseTo(34.9, 2);
    expect(json.sensitivity).toHaveLength(4);
  });

  test('POST /api/founder/unit-economics returns 400 on invalid input', async () => {
    const app = createApp();
    const res = await app.request('/api/founder/unit-economics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ business: 'Bad', unit: 'order', price: -5 }),
    });
    expect(res.status).toBe(400);
  });

  test('POST /api/founder/panel/simulate returns tally, pricing, and verdict', async () => {
    const app = createApp();
    const res = await app.request('/api/founder/panel/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pitch: 'VIP bundle: 3 sessions for $120 with instant WhatsApp scheduling.',
        currentPrice: 120,
        count: 15,
        seed: 7,
        customer: {
          business: 'Studio',
          target: 'Busy founders',
          segments: [{ name: 'Solo Founder', share: 1, income: [70000, 140000] }],
          behaviours: [{ name: 'Speed Seeker', share: 1, how: 'Books fast if clear' }],
          objections: ['Is it worth $120?'],
        },
      }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.tally.answered).toBe(15);
    expect(json.pricing).not.toBeNull();
  });
});

const founderServer = (founderTools?: boolean) => {
  const memoryStore = new MemoryStore({ dataDir: ':memory:' });
  return {
    memoryStore,
    app: createApiServer({
      memoryStore,
      whatsappClient: new WhatsAppSocketClient(),
      moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub(new GeminiClient({ apiKey: 'test-key' })), memoryStore),
      sse: new SSEBroadcaster(),
      ...(founderTools === undefined ? {} : { founderTools }),
    }),
  };
};
const founderPost = (app: ReturnType<typeof founderServer>['app']) => app.request('/api/founder/unit-economics', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
});

describe('#265 founder tools are off in the product API by default', () => {
  test('answers 404 unless the install opts in', async () => {
    const off = founderServer();
    try {
      expect((await founderPost(off.app)).status).toBe(404);
    } finally {
      off.memoryStore.close();
    }
    const on = founderServer(true);
    try {
      expect((await founderPost(on.app)).status).not.toBe(404);
    } finally {
      on.memoryStore.close();
    }
  });
});
