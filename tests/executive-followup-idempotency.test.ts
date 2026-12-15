import { afterEach, describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { createExecutiveSenders } from '../src/agent/team-coordinator/executive/executive-sender';
import { FollowUpAutopilot } from '../src/agent/team-coordinator/executive/followup-autopilot';
import { MemoryStore } from '../src/domain/memory-store';
import { SendIntentService } from '../src/domain/send-intent-service';
import { testDataDir } from './helpers/test-data-dir';

const EMPLOYEE = '201000000001@s.whatsapp.net';
const CEO_CHAT = '201000000009@s.whatsapp.net';
/** 07:30 UTC = 09:30 Cairo, outside quiet hours (business hours). */
const NOW = Date.UTC(2026, 11, 11, 7, 30);
/** 16:00 UTC = 18:00 Cairo, matches 18:00 digest slot. */
const DIGEST_TIME = Date.UTC(2026, 11, 11, 16, 5);

const closers: Array<{ close(): void }> = [];
afterEach(() => {
  for (const item of closers.splice(0)) {
    try {
      item.close();
    } catch {
      // ignore already closed
    }
  }
});

function createHarness(dataDir: string, transport: Array<{ chatId: string; text: string }>, currentTime = NOW) {
  const memory = new MemoryStore({ dataDir });
  const store = new CeoExecutiveSettingsStore(dataDir);
  closers.push(memory, store);

  memory.setChatMode(EMPLOYEE, 'autopilot');
  memory.setChatMode(CEO_CHAT, 'autopilot');

  const policyVersion = 1;
  const service = new SendIntentService({
    memoryStore: memory,
    sendText: async (chatId, text) => {
      transport.push({ chatId, text });
      return { messageId: `native-${transport.length}` };
    },
  });

  const senders = createExecutiveSenders({
    getService: () => service,
    getLedger: () => memory.getSendLedger(),
    policyRevision: () => policyVersion,
  });

  const autopilot = (targetStore: CeoExecutiveSettingsStore = store, clock = currentTime) =>
    new FollowUpAutopilot({
      store: targetStore,
      memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const },
      publishSse: () => {},
      now: () => clock,
      sendDirectMessage: senders.sendText,
    });

  return { memory, store, service, senders, autopilot };
}

function crashOnFirstUpdate(store: CeoExecutiveSettingsStore): CeoExecutiveSettingsStore {
  let crashed = false;
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'updateFollowUpThreadState' && !crashed) {
        return () => {
          crashed = true;
          throw new Error('process killed during thread state update');
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function crashOnFirstSettingsUpdate(store: CeoExecutiveSettingsStore): CeoExecutiveSettingsStore {
  let crashed = false;
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'updateSettings' && !crashed) {
        return () => {
          crashed = true;
          throw new Error('process killed during settings update');
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function catchError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

describe('Executive Follow-Up Automation Idempotency (FL-067)', () => {
  it('deduplicates employee nudges across process restart when crash occurs before thread state commit', async () => {
    const dataDir = testDataDir('exec-nudge-crash');
    const transport: Array<{ chatId: string; text: string }> = [];

    // Session 1: Setup thread and simulate crash on state update
    {
      const h1 = createHarness(dataDir, transport, NOW);
      h1.store.updateSettings({
        executionMode: 'direct',
        autoFollowUpEnabled: true,
        nudgeIntervalsMinutes: [60, 60],
        digestTimes: ['18:00'],
        timeZone: 'Africa/Cairo',
      });
      h1.store.upsertFollowUpThread(
        {
          chatId: EMPLOYEE,
          employeeName: 'Sara',
          taskSummary: 'Campaign B copy',
          taskKey: 'task_b',
          ceoChatId: CEO_CHAT,
          nextNudgeAt: NOW - 1000,
        },
        NOW - 60_000,
      );

      // Tick with crashing store
      const err = await catchError(h1.autopilot(crashOnFirstUpdate(h1.store)).tick());
      expect(err).toBe('process killed during thread state update');
      expect(transport).toHaveLength(1);
      expect(transport[0]?.chatId).toBe(EMPLOYEE);

      // Verify thread nudge count did NOT advance due to crash
      expect(h1.store.getFollowUpThread(EMPLOYEE)?.nudgeCount).toBe(0);

      // Close session 1
      h1.memory.close();
      h1.store.close();
    }

    // Session 2: Fresh process start pointing to same persisted database
    {
      const h2 = createHarness(dataDir, transport, NOW);

      // Thread is still due for nudge #1 on disk
      const thread = h2.store.getFollowUpThread(EMPLOYEE);
      expect(thread?.nudgeCount).toBe(0);
      expect(thread?.nextNudgeAt).toBeLessThanOrEqual(NOW);

      // Autopilot ticks again
      const result = await h2.autopilot().tick();
      expect(result.nudged).toBe(1);

      // CRITICAL FL-067 ASSERTION: Transport was NOT called again; transport length remains strictly 1!
      expect(transport).toHaveLength(1);

      // Store now successfully advanced to nudgeCount = 1
      expect(h2.store.getFollowUpThread(EMPLOYEE)?.nudgeCount).toBe(1);
    }
  });

  it('deduplicates check-in questions on missed commitments across process restart', async () => {
    const dataDir = testDataDir('exec-checkin-crash');
    const transport: Array<{ chatId: string; text: string }> = [];

    // Session 1: Setup eta_committed thread that has missed its ETA
    {
      const h1 = createHarness(dataDir, transport, NOW);
      h1.store.updateSettings({
        executionMode: 'direct',
        autoFollowUpEnabled: true,
        nudgeIntervalsMinutes: [60, 60],
        digestTimes: [],
        timeZone: 'Africa/Cairo',
      });
      h1.store.upsertFollowUpThread(
        {
          chatId: EMPLOYEE,
          employeeName: 'Omar',
          taskSummary: 'Deliver API schema',
          taskKey: 'task_api',
          ceoChatId: CEO_CHAT,
          nextNudgeAt: NOW - 1000,
        },
        NOW - 120_000,
      );
      // Mark as eta_committed with an ETA in the past
      h1.store.updateFollowUpThreadState(
        EMPLOYEE,
        {
          state: 'eta_committed',
          etaAt: NOW - 60_000,
          nextNudgeAt: NOW - 1000,
        },
        NOW - 30_000,
      );

      // Tick with crashing store
      const err = await catchError(h1.autopilot(crashOnFirstUpdate(h1.store)).tick());
      expect(err).toBe('process killed during thread state update');
      expect(transport).toHaveLength(1);
      expect(transport[0]?.chatId).toBe(EMPLOYEE);

      // Check-in was sent over network but checkInSentAt not recorded due to crash
      expect(h1.store.getFollowUpThread(EMPLOYEE)?.checkInSentAt).toBeNull();

      h1.memory.close();
      h1.store.close();
    }

    // Session 2: Process recovery
    {
      const h2 = createHarness(dataDir, transport, NOW);

      // Check-in should still be triggered by autopilot
      const threadBefore = h2.store.getFollowUpThread(EMPLOYEE);
      expect(threadBefore?.checkInSentAt).toBeNull();

      await h2.autopilot().tick();

      // Transport called ZERO additional times
      expect(transport).toHaveLength(1);

      // State now reflects recorded check-in
      const threadAfter = h2.store.getFollowUpThread(EMPLOYEE);
      expect(threadAfter?.checkInSentAt).toBe(NOW);
      expect(threadAfter?.missedCommitments).toBe(1);
    }
  });

  it('deduplicates daily digests across process restart if settings update crashes', async () => {
    const dataDir = testDataDir('exec-digest-crash');
    const transport: Array<{ chatId: string; text: string }> = [];

    // Session 1: Trigger digest at 18:05 Cairo time and simulate crash
    {
      const h1 = createHarness(dataDir, transport, DIGEST_TIME);
      h1.store.updateSettings({
        ceoPhone: CEO_CHAT,
        executionMode: 'direct',
        autoFollowUpEnabled: true,
        digestTimes: ['18:00'],
        timeZone: 'Africa/Cairo',
      });
      h1.store.upsertFollowUpThread(
        {
          chatId: EMPLOYEE,
          employeeName: 'Sara',
          taskSummary: 'Draft launch notes',
          taskKey: 'task_launch',
          ceoChatId: CEO_CHAT,
          nextNudgeAt: DIGEST_TIME + 100_000,
        },
        DIGEST_TIME - 60_000,
      );

      // Autopilot tick crashes during updateSettings
      const err = await catchError(h1.autopilot(crashOnFirstSettingsUpdate(h1.store), DIGEST_TIME).tick());
      expect(err).toBe('process killed during settings update');
      expect(transport).toHaveLength(1);
      expect(transport[0]?.chatId).toBe(CEO_CHAT);

      // lastDigestSlot was not committed
      expect(h1.store.getSettings().lastDigestSlot).toBeNull();

      h1.memory.close();
      h1.store.close();
    }

    // Session 2: Process recovery at 18:06 Cairo time (same 15m digest slot window)
    {
      const recoveryTime = DIGEST_TIME + 60_000;
      const h2 = createHarness(dataDir, transport, recoveryTime);

      const result = await h2.autopilot(h2.store, recoveryTime).tick();
      expect(result.digestSent).toBe(true);

      // Transport received NO duplicate digest
      expect(transport).toHaveLength(1);

      // lastDigestSlot is now persisted
      expect(h2.store.getSettings().lastDigestSlot).toContain('18:00');
    }
  });
});
