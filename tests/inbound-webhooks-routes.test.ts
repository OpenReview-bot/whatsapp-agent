import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { MemoryStore } from '../src/domain/memory-store';
import { registerInboundWebhookRoutes } from '../src/server/inbound-webhook-routes';
import { SSEBroadcaster } from '../src/server/sse';
import { WEBHOOK_SECRET_MASK } from '../src/webhooks/inbound-webhook-types';
import { isRecord } from '../src/mcp/records';
import { testDataDir } from './helpers/test-data-dir';

async function readJsonObj(res: Response): Promise<Record<string, unknown>> {
  const data: unknown = await res.json();
  return isRecord(data) ? data : {};
}

function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function buildTestApp(ownerAuthorized: boolean) {
  const memoryStore = new MemoryStore({ dataDir: testDataDir('wh-routes') });
  const app = new Hono();
  const sse = new SSEBroadcaster();
  registerInboundWebhookRoutes(app, { memoryStore, sse }, { isVerifiedDashboardOwner: () => ownerAuthorized });
  return { app, memoryStore };
}

describe('inbound webhook REST routes', () => {
  test('denies unauthenticated access to owner management endpoints', async () => {
    const { app, memoryStore } = buildTestApp(false);
    const res = await app.request('/api/webhooks/endpoints');
    expect(res.status).toBe(401);
    const body = await readJsonObj(res);
    expect(body.code).toBe('OWNER_AUTH_REQUIRED');

    const qRes = await app.request('/api/webhooks/endpoints/queue');
    expect(qRes.status).toBe(401);
    memoryStore.close();
  });

  test('accepts signed Shopify intake with 202 dedup, masks secrets, rejects 413/401, and simulates test orders', async () => {
    const { app, memoryStore } = buildTestApp(true);
    const hmacSecret = ['whsec', 'test', 'hmac', 'value'].join('_');

    const createRes = await app.request('/api/webhooks/endpoints', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shopify Store', sourceType: 'shopify', hmacSecret }),
    });
    expect(createRes.status).toBe(201);
    const created = await readJsonObj(createRes);
    const endpoint = isRecord(created.endpoint) ? created.endpoint : {};
    const endpointId = asStr(endpoint.id);
    const webhookPath = asStr(created.webhookPath);
    expect(endpoint.hasHmacSecret).toBe(true);
    expect(endpoint.maskedSecretToken).toBe(WEBHOOK_SECRET_MASK);
    expect(endpoint.maskedHmacSecret).toBe(WEBHOOK_SECRET_MASK);

    const listRes = await app.request('/api/webhooks/endpoints');
    expect(listRes.status).toBe(200);
    const listed = await readJsonObj(listRes);
    const endpoints = Array.isArray(listed.endpoints) ? listed.endpoints : [];
    const first = isRecord(endpoints[0]) ? endpoints[0] : {};
    expect(first.maskedSecretToken).toBe(WEBHOOK_SECRET_MASK);

    // Oversized body (>256 KB) must return 413 before parsing.
    const bigRes = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(260 * 1024),
    });
    expect(bigRes.status).toBe(413);

    const payload = JSON.stringify({
      id: 777,
      name: '#777',
      currency: 'SAR',
      total_price: '450.00',
      payment_gateway_names: ['COD'],
      customer: { first_name: 'Ali', phone: '+966551234567' },
    });

    // Missing/bad HMAC returns 401.
    const badHmacRes = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-shopify-hmac-sha256': 'bad' },
      body: payload,
    });
    expect(badHmacRes.status).toBe(401);

    // Valid HMAC returns 202 and deduplicates on retry.
    const sig = createHmac('sha256', hmacSecret).update(payload, 'utf8').digest('base64');
    const okRes = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-shopify-hmac-sha256': sig },
      body: payload,
    });
    expect(okRes.status).toBe(202);
    const okJson = await readJsonObj(okRes);
    expect(okJson.accepted).toBe(true);
    expect(okJson.duplicate).toBe(false);
    const jobId = asStr(okJson.jobId);

    const dupRes = await app.request(webhookPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-shopify-hmac-sha256': sig },
      body: payload,
    });
    expect(dupRes.status).toBe(202);
    const dupJson = await readJsonObj(dupRes);
    expect(dupJson.duplicate).toBe(true);

    // Simulate endpoint queues a test order.
    const simRes = await app.request(`/api/webhooks/endpoints/${endpointId}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+966551234567', eventType: 'order.created', isCashOnDelivery: true }),
    });
    expect(simRes.status).toBe(202);

    // Queue list + cancel + retry.
    const cancelRes = await app.request(`/api/webhooks/endpoints/queue/${jobId}/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    const retryRes = await app.request(`/api/webhooks/endpoints/queue/${jobId}/retry`, { method: 'POST' });
    expect(retryRes.status).toBe(200);

    const delRes = await app.request(`/api/webhooks/endpoints/${endpointId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    memoryStore.close();
  });
});
