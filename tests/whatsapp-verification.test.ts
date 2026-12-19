import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { WAMessage } from '@whiskeysockets/baileys';
import { FakeSocketEvents } from './fixtures/fake-socket-events';
import { WhatsAppVerificationStore } from '../src/domain/whatsapp-verification-store';
import {
  WhatsAppVerificationService,
  verificationConfigFromPersona,
  type VerificationProbeResult,
  type WhatsAppVerificationProbe,
} from '../src/domain/whatsapp-verification';
import { isPersonaPatch } from '../src/domain/assistant-settings';
import { classifyFailure } from '../src/domain/failure-classification';
import {
  catalogSampleData,
  isCatalogEvent,
  mapVerificationUpdated,
  validateCatalogData,
  type CatalogEmission,
} from '../src/domain/event-catalog';
import { transportCapabilities, supportsFeature } from '../src/transport/capabilities';
import { WhatsAppSocketClient, type WhatsAppSocketPort } from '../src/transport/whatsapp-socket';

// #493: sends to unregistered numbers waste quota, pollute failure stats and
// raise ban risk. These tests pin the verification core: the TTL cache with
// distinct positive/negative lifetimes, the fail-safe rule (a failed check
// is unknown, never "not on WhatsApp"), the rate guard (batching, bounded
// concurrency, cooldown, circuit breaker), LID capture, catalog transitions,
// and the Baileys probe.

const CHAT = '201000000001@s.whatsapp.net';
const CHAT2 = '201000000002@s.whatsapp.net';
const GROUP = '120207000000000000@g.us';
const LID = '88481234567890@lid';
const T0 = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a defined value');
  return value;
}

class FakeProbe implements WhatsAppVerificationProbe {
  readonly batches: string[][] = [];
  readonly answers = new Map<string, VerificationProbeResult>();
  failure: Error | undefined;
  delayMs = 0;
  active = 0;
  maxActive = 0;

  async verifyBatch(phoneDigitsList: readonly string[]): Promise<ReadonlyMap<string, VerificationProbeResult>> {
    this.batches.push([...phoneDigitsList]);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      if (this.failure) throw this.failure;
      const out = new Map<string, VerificationProbeResult>();
      for (const digits of phoneDigitsList) {
        const answer = this.answers.get(digits);
        if (answer) out.set(digits, answer);
      }
      return out;
    } finally {
      this.active--;
    }
  }
}

function makeService(options: {
  probe?: FakeProbe;
  now?: () => number;
  hasInboundHistory?: (chatId: string) => boolean;
  captureLid?: (phoneJid: string, lidJid: string) => void;
  emitCatalog?: (emission: CatalogEmission) => void;
  enabled?: boolean;
  maxBatchSize?: number;
  maxConcurrentBatches?: number;
  attemptCooldownMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
} = {}) {
  const store = new WhatsAppVerificationStore(new Database(':memory:'));
  const probe = options.probe ?? new FakeProbe();
  const service = new WhatsAppVerificationService({
    store,
    probe,
    config: () => ({
      enabled: options.enabled !== false,
      positiveTtlMs: 30 * DAY,
      negativeTtlMs: 7 * DAY,
    }),
    now: options.now ?? (() => T0),
    ...(options.hasInboundHistory ? { hasInboundHistory: options.hasInboundHistory } : {}),
    ...(options.captureLid ? { captureLid: options.captureLid } : {}),
    ...(options.emitCatalog ? { emitCatalog: options.emitCatalog } : {}),
    ...(options.maxBatchSize !== undefined ? { maxBatchSize: options.maxBatchSize } : {}),
    ...(options.maxConcurrentBatches !== undefined ? { maxConcurrentBatches: options.maxConcurrentBatches } : {}),
    ...(options.attemptCooldownMs !== undefined ? { attemptCooldownMs: options.attemptCooldownMs } : {}),
    ...(options.circuitFailureThreshold !== undefined ? { circuitFailureThreshold: options.circuitFailureThreshold } : {}),
    ...(options.circuitCooldownMs !== undefined ? { circuitCooldownMs: options.circuitCooldownMs } : {}),
  });
  return { store, probe, service };
}

describe('verification store (#493)', () => {
  it('persists a verdict and reports the transition only on creation or flip', () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    const first = store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 30 * DAY,
    });
    expect(first.transitioned).toBe(true);
    expect(first.record.checkCount).toBe(1);
    const refresh = store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0 + DAY, expiresAt: T0 + 31 * DAY,
    });
    expect(refresh.transitioned).toBe(false);
    expect(refresh.record.checkCount).toBe(2);
    const flip = store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0 + 2 * DAY, expiresAt: T0 + 9 * DAY,
    });
    expect(flip.transitioned).toBe(true);
    expect(flip.previousStatus).toBe('on_whatsapp');
  });

  it('proven-reachable observations write only when missing, stale, or negative', () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    const created = store.recordProvenReachable({
      phoneDigits: '201000000001', chatId: CHAT, source: 'inbound', now: T0, expiresAt: T0 + 30 * DAY,
    });
    expect(created?.record.status).toBe('on_whatsapp');
    const fresh = store.recordProvenReachable({
      phoneDigits: '201000000001', chatId: CHAT, source: 'inbound', now: T0 + 1000, expiresAt: T0 + 30 * DAY,
    });
    expect(fresh).toBeUndefined();
    store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0 + 2000, expiresAt: T0 + 7 * DAY,
    });
    const flipped = store.recordProvenReachable({
      phoneDigits: '201000000001', chatId: CHAT, source: 'inbound', now: T0 + 3000, expiresAt: T0 + 30 * DAY,
    });
    expect(flipped?.transitioned).toBe(true);
    expect(flipped?.previousStatus).toBe('not_on_whatsapp');
  });

  it('a failed attempt can never create or flip a status', () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    store.recordAttemptFailure('201000000001', 'WHATSAPP_NOT_CONNECTED', T0);
    expect(store.getByDigits('201000000001')).toBeUndefined();
    store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 30 * DAY,
    });
    store.recordAttemptFailure('201000000001', 'timeout', T0 + 1000);
    const record = must(store.getByDigits('201000000001'));
    expect(record.status).toBe('on_whatsapp');
    expect(record.consecutiveFailures).toBe(1);
    expect(record.lastErrorClass).toBe('timeout');
  });

  it('invalidates by number-change signal and prunes past the grace window', () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 7 * DAY,
    });
    expect(store.invalidate('201000000001')).toBe(true);
    expect(store.getByDigits('201000000001')).toBeUndefined();
    expect(store.invalidate('201000000001')).toBe(false);
    store.upsertResult({
      phoneDigits: '201000000002', chatId: CHAT2, status: 'on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 30 * DAY,
    });
    expect(store.prune(T0 + 61 * DAY)).toBe(1);
    expect(store.stats(T0).total).toBe(0);
  });

  it('reports stats split by status, freshness, and captured LIDs', () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    store.upsertResult({
      phoneDigits: '201000000001', chatId: CHAT, status: 'on_whatsapp', lidJid: LID,
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 30 * DAY,
    });
    store.upsertResult({
      phoneDigits: '201000000002', chatId: CHAT2, status: 'not_on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0 - 10 * DAY, expiresAt: T0 - 3 * DAY,
    });
    expect(store.stats(T0)).toEqual({
      total: 2, onWhatsapp: 1, notOnWhatsapp: 1, fresh: 1, stale: 1, withLid: 1,
    });
    expect(store.list({ status: 'not_on_whatsapp' }).total).toBe(1);
    expect(store.list({ staleBefore: T0 }).total).toBe(1);
    expect(store.getByLid(LID)?.phoneDigits).toBe('201000000001');
  });
});

describe('verification service decisions (#493)', () => {
  it('verifies live on a cache miss and caches with distinct positive/negative TTLs', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true });
    const on = await service.check(CHAT);
    expect(on).toMatchObject({ status: 'on_whatsapp', source: 'live', phoneDigits: '201000000001' });
    expect(on.expiresAt).toBe(T0 + 30 * DAY);
    const off = await service.check(CHAT2);
    expect(off).toMatchObject({ status: 'not_on_whatsapp', source: 'live' });
    expect(off.expiresAt).toBe(T0 + 7 * DAY);
    expect(probe.batches).toEqual([['201000000001'], ['201000000002']]);
  });

  it('serves a fresh verdict from cache without touching the transport', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true });
    await service.check(CHAT);
    const again = await service.check(CHAT);
    expect(again.source).toBe('cache');
    expect(probe.batches).toHaveLength(1);
    expect(service.stats().cacheHits).toBe(1);
  });

  it('rechecks a stale verdict live and flips it when the number registered', async () => {
    let now = T0;
    const { probe, service } = makeService({ now: () => now });
    const first = await service.check(CHAT);
    expect(first.status).toBe('not_on_whatsapp');
    now = T0 + 8 * DAY;
    probe.answers.set('201000000001', { exists: true });
    const second = await service.check(CHAT);
    expect(second).toMatchObject({ status: 'on_whatsapp', source: 'live' });
    expect(second.expiresAt).toBe(now + 30 * DAY);
  });

  it('fails safe: a transport failure is unknown and never writes a negative verdict', async () => {
    const { store, probe, service } = makeService();
    probe.failure = Object.assign(new Error('socket closed'), { code: 'WHATSAPP_NOT_CONNECTED' });
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'unknown', source: 'fail_safe' });
    expect(store.getByDigits('201000000001')).toBeUndefined();
    expect(service.stats().probeFailures).toBe(1);
    expect(service.stats().unknowns).toBe(1);
  });

  it('keeps a stale positive usable as previousStatus when the recheck fails', async () => {
    let now = T0;
    const { probe, service } = makeService({ now: () => now, attemptCooldownMs: 0 });
    probe.answers.set('201000000001', { exists: true });
    await service.check(CHAT);
    now = T0 + 31 * DAY;
    probe.failure = new Error('timeout');
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'unknown', source: 'fail_safe', previousStatus: 'on_whatsapp' });
  });

  it('is honestly unsupported without a probe (Meta Cloud validates server-side)', async () => {
    const store = new WhatsAppVerificationStore(new Database(':memory:'));
    const service = new WhatsAppVerificationService({
      store,
      config: () => ({ enabled: true, positiveTtlMs: 30 * DAY, negativeTtlMs: 7 * DAY }),
      now: () => T0,
    });
    expect(service.supported).toBe(false);
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'unknown', source: 'unsupported' });
    expect(store.stats(T0).total).toBe(0);
  });

  it('does not verify groups or other non-phone chats', async () => {
    const { probe, service } = makeService();
    const decision = await service.check(GROUP);
    expect(decision).toMatchObject({ status: 'unknown', source: 'not_applicable' });
    expect(probe.batches).toHaveLength(0);
  });

  it('respects the disabled toggle without touching cache or transport', async () => {
    const { probe, service } = makeService({ enabled: false });
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'unknown', source: 'disabled' });
    expect(probe.batches).toHaveLength(0);
  });

  it('canonicalizes variant numbers before the cache key and the probe', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true });
    const decision = await service.check('01000000001');
    expect(decision.phoneDigits).toBe('201000000001');
    expect(probe.batches).toEqual([['201000000001']]);
    const cached = await service.check(CHAT);
    expect(cached.source).toBe('cache');
  });

  it('proves registration from inbound history without a live check on warm start', async () => {
    const { probe, service } = makeService({ hasInboundHistory: (chatId) => chatId === CHAT });
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'on_whatsapp', source: 'inbound_history' });
    expect(probe.batches).toHaveLength(0);
  });

  it('verifies a LID chat through its captured phone mapping', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true, lidJid: LID });
    await service.check(CHAT);
    const viaLid = await service.check(LID);
    expect(viaLid).toMatchObject({ status: 'on_whatsapp', source: 'cache', phoneDigits: '201000000001' });
  });

  it('captures the LID into the store and the identity callback', async () => {
    const captured: Array<[string, string]> = [];
    const { store, probe, service } = makeService({
      captureLid: (phoneJid, lidJid) => { captured.push([phoneJid, lidJid]); },
    });
    probe.answers.set('201000000001', { exists: true, lidJid: LID });
    const decision = await service.check(CHAT);
    expect(decision.lidJid).toBe(LID);
    expect(store.getByDigits('201000000001')?.lidJid).toBe(LID);
    expect(captured).toEqual([[CHAT, LID]]);
  });

  it('emits the catalog event on transitions only', async () => {
    let now = T0;
    const emissions: CatalogEmission[] = [];
    const { probe, service } = makeService({
      now: () => now,
      emitCatalog: (emission) => { emissions.push(emission); },
    });
    await service.check(CHAT);
    expect(emissions).toHaveLength(1);
    expect(emissions[0]?.event).toBe('contact.verification_updated');
    expect(emissions[0]?.data).toMatchObject({ chatId: CHAT, status: 'not_on_whatsapp' });
    now = T0 + 8 * DAY;
    await service.check(CHAT);
    expect(emissions).toHaveLength(1);
    now = T0 + 16 * DAY;
    probe.answers.set('201000000001', { exists: true });
    await service.check(CHAT);
    expect(emissions).toHaveLength(2);
    expect(emissions[1]?.data).toMatchObject({ status: 'on_whatsapp', previousStatus: 'not_on_whatsapp' });
  });

  it('recordInbound flips a negative verdict when the number registers and writes', async () => {
    const { service } = makeService();
    await service.check(CHAT);
    expect(service.peek(CHAT)?.status).toBe('not_on_whatsapp');
    service.recordInbound(CHAT);
    expect(service.peek(CHAT)?.status).toBe('on_whatsapp');
    const decision = await service.check(CHAT);
    expect(decision).toMatchObject({ status: 'on_whatsapp', source: 'cache' });
  });

  it('manual recheck bypasses a fresh cache verdict', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true });
    await service.check(CHAT);
    probe.answers.set('201000000001', { exists: false });
    const decision = await service.recheck(CHAT);
    expect(decision).toMatchObject({ status: 'not_on_whatsapp', source: 'live' });
    expect(probe.batches).toHaveLength(2);
  });
});

describe('verification rate guard (#493)', () => {
  it('coalesces a batch preflight into one transport query and dedupes numbers', async () => {
    const { probe, service } = makeService();
    probe.answers.set('201000000001', { exists: true });
    const decisions = await service.verifyMany([CHAT, CHAT2, CHAT, '01000000001']);
    expect(probe.batches).toEqual([['201000000001', '201000000002']]);
    expect(decisions.get(CHAT)?.status).toBe('on_whatsapp');
    expect(decisions.get(CHAT2)?.status).toBe('not_on_whatsapp');
  });

  it('chunks oversized preflights at the batch bound', async () => {
    const { probe, service } = makeService({ maxBatchSize: 2 });
    const chats = ['201000000001', '201000000002', '201000000003', '201000000004', '201000000005']
      .map((digits) => `${digits}@s.whatsapp.net`);
    await service.verifyMany(chats);
    expect(probe.batches.map((batch) => batch.length)).toEqual([2, 2, 1]);
  });

  it('bounds concurrent transport batches', async () => {
    const { probe, service } = makeService({ maxBatchSize: 1, maxConcurrentBatches: 2 });
    probe.delayMs = 25;
    const chats = Array.from({ length: 6 }, (_, i) => `20100000000${i + 1}@s.whatsapp.net`);
    await service.verifyMany(chats);
    expect(probe.maxActive).toBeLessThanOrEqual(2);
    expect(probe.batches).toHaveLength(6);
  });

  it('cools down per number after a failed attempt, then retries', async () => {
    let now = T0;
    const { probe, service } = makeService({ now: () => now, attemptCooldownMs: 60_000 });
    probe.failure = new Error('boom');
    expect((await service.check(CHAT)).source).toBe('fail_safe');
    probe.failure = undefined;
    probe.answers.set('201000000001', { exists: true });
    const cooled = await service.check(CHAT);
    expect(cooled).toMatchObject({ status: 'unknown', source: 'fail_safe' });
    expect(probe.batches).toHaveLength(1);
    now = T0 + 61_000;
    const retried = await service.check(CHAT);
    expect(retried).toMatchObject({ status: 'on_whatsapp', source: 'live' });
  });

  it('opens the circuit breaker after consecutive batch failures and recovers', async () => {
    let now = T0;
    const { probe, service } = makeService({
      now: () => now, attemptCooldownMs: 0, circuitFailureThreshold: 2, circuitCooldownMs: 30_000,
    });
    probe.failure = new Error('boom');
    await service.check(CHAT);
    await service.check(CHAT2);
    expect(service.stats().circuitOpen).toBe(true);
    probe.failure = undefined;
    probe.answers.set('201000000001', { exists: true });
    const blocked = await service.check(CHAT);
    expect(blocked).toMatchObject({ status: 'unknown', source: 'fail_safe' });
    expect(probe.batches).toHaveLength(2);
    now = T0 + 31_000;
    const recovered = await service.check(CHAT);
    expect(recovered).toMatchObject({ status: 'on_whatsapp', source: 'live' });
    expect(service.stats().circuitOpen).toBe(false);
  });
});

describe('verification settings, classifier, capabilities, catalog (#493)', () => {
  it('validates the persona TTL bounds and defaults', () => {
    expect(isPersonaPatch({ whatsappVerificationEnabled: false })).toBe(true);
    expect(isPersonaPatch({ whatsappVerificationPositiveTtlDays: 30 })).toBe(true);
    expect(isPersonaPatch({ whatsappVerificationPositiveTtlDays: 0 })).toBe(false);
    expect(isPersonaPatch({ whatsappVerificationPositiveTtlDays: 366 })).toBe(false);
    expect(isPersonaPatch({ whatsappVerificationNegativeTtlDays: 7 })).toBe(true);
    expect(isPersonaPatch({ whatsappVerificationNegativeTtlDays: 91 })).toBe(false);
    expect(isPersonaPatch({ whatsappVerificationNegativeTtlDays: 1.5 })).toBe(false);
    expect(verificationConfigFromPersona({})).toEqual({
      enabled: true, positiveTtlMs: 30 * DAY, negativeTtlMs: 7 * DAY,
    });
    expect(verificationConfigFromPersona({ whatsappVerificationEnabled: false, whatsappVerificationPositiveTtlDays: 10 }))
      .toMatchObject({ enabled: false, positiveTtlMs: 10 * DAY });
  });

  it('classifies not-on-WhatsApp as a permanent failure', () => {
    expect(classifyFailure({ code: 'not_on_whatsapp' })).toBe('permanent');
    expect(classifyFailure(new Error('Recipient is not on WhatsApp'))).toBe('permanent');
    expect(classifyFailure(new Error('socket timeout'))).toBe('transient');
  });

  it('declares the capability honestly per transport', () => {
    expect(supportsFeature(transportCapabilities('baileys'), 'whatsapp-verification')).toBe(true);
    expect(supportsFeature(transportCapabilities('meta-cloud'), 'whatsapp-verification')).toBe(false);
    const meta = transportCapabilities('meta-cloud').find((row) => row.feature === 'whatsapp-verification');
    expect(meta?.reason).toMatch(/server-side/i);
  });

  it('registers the catalog event with a valid sample and mapper', () => {
    expect(isCatalogEvent('contact.verification_updated')).toBe(true);
    expect(validateCatalogData('contact.verification_updated', catalogSampleData('contact.verification_updated')).ok).toBe(true);
    const emission = mapVerificationUpdated({
      chatId: CHAT, status: 'not_on_whatsapp', previousStatus: 'on_whatsapp',
      source: 'onwhatsapp', checkedAt: T0, expiresAt: T0 + 7 * DAY,
    });
    expect(emission.event).toBe('contact.verification_updated');
    expect(validateCatalogData(emission.event, emission.data).ok).toBe(true);
    expect(emission.data).toMatchObject({ chatId: CHAT, status: 'not_on_whatsapp', previousStatus: 'on_whatsapp' });
  });
});

interface FakeCreds {
  registered: boolean;
  me: { id: string };
}

class FakeSocket implements WhatsAppSocketPort {
  readonly ev = new FakeSocketEvents();
  user = { id: '201000000000:5@s.whatsapp.net', name: 'Test' };
  readonly authState: WhatsAppSocketPort['authState'];
  readonly onWhatsAppCalls: string[][] = [];
  results: Array<{ jid: string; exists: boolean }> | undefined = [];
  readonly lidByPn = new Map<string, string>();
  readonly signalRepository: WhatsAppSocketPort['signalRepository'];

  constructor(creds: FakeCreds, withOnWhatsApp = true) {
    this.authState = { creds };
    if (!withOnWhatsApp) {
      Object.defineProperty(this, 'onWhatsApp', { value: undefined });
    }
    this.signalRepository = {
      lidMapping: {
        getPNForLID: async () => null,
        getLIDForPN: async (pn: string) => this.lidByPn.get(pn) ?? null,
      },
    };
  }

  async sendMessage(): Promise<WAMessage> { return { key: { id: 'out-1' } }; }
  async requestPairingCode(): Promise<string> { return 'code'; }
  async sendPresenceUpdate() {}
  async end() {}
  async onWhatsApp(...phoneNumber: string[]): Promise<Array<{ jid: string; exists: boolean }> | undefined> {
    this.onWhatsAppCalls.push(phoneNumber);
    return this.results;
  }
}

const registeredCreds: FakeCreds = { registered: true, me: { id: '201000000000:5@s.whatsapp.net' } };

async function startedClient(withOnWhatsApp = true) {
  const sockets: FakeSocket[] = [];
  const sessionDir = mkdtempSync(join(tmpdir(), 'wa-verify-'));
  const client = new WhatsAppSocketClient({
    sessionDir,
    socketFactory: () => {
      const sock = new FakeSocket(registeredCreds, withOnWhatsApp);
      sockets.push(sock);
      return sock;
    },
    authStateFactory: async () => ({
      state: { creds: registeredCreds, keys: { get: async () => ({}) } },
      saveCreds: async () => {},
    }),
    versionProvider: async () => ({ version: [2, 3000, 0] }),
    reconnectDelays: { baseMs: 5, maxMs: 20 },
  });
  await client.start();
  const sock = must(sockets[0]);
  await sock.ev.emit('connection.update', { connection: 'open' });
  return { client, sock, cleanup: async () => { await client.disconnect(); rmSync(sessionDir, { recursive: true, force: true }); } };
}

describe('Baileys onWhatsApp probe (#493)', () => {
  it('maps exists, absent, and LID results per number', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      sock.results = [{ jid: CHAT, exists: true }];
      sock.lidByPn.set(CHAT, LID);
      const results = await client.verifyOnWhatsApp(['201000000001', '201000000002']);
      expect(sock.onWhatsAppCalls).toEqual([[CHAT, CHAT2]]);
      expect(results.get('201000000001')).toEqual({ exists: true, lidJid: LID });
      expect(results.has('201000000002')).toBe(false);
      expect(client.lidFor(CHAT)).toBe(LID);
    } finally {
      await cleanup();
    }
  });

  it('treats an undefined USync answer as a failed query, not as not-on-WhatsApp', async () => {
    const { client, sock, cleanup } = await startedClient();
    try {
      sock.results = undefined;
      expect(client.verifyOnWhatsApp(['201000000001'])).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });

  it('fails honestly when the socket port has no onWhatsApp support', async () => {
    const { client, cleanup } = await startedClient(false);
    try {
      expect(client.verifyOnWhatsApp(['201000000001'])).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });
});
