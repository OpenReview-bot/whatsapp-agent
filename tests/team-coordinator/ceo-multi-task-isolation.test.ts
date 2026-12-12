import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { FollowUpAutopilot } from '../../src/agent/team-coordinator/executive/followup-autopilot';
import { testDataDir } from '../helpers/test-data-dir';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';

describe('Executive Follow-Up Multi-Task Isolation (#250)', () => {
  it('preserves multiple concurrent tasks assigned to the same employee', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const empChatId = '201000000001@s.whatsapp.net';

    // Assign first task
    const t1 = store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Campaign A designs',
      ceoChatId: 'ceo@s.whatsapp.net',
    });

    // Assign second task to the same employee
    const t2 = store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Landing page copy',
      ceoChatId: 'ceo@s.whatsapp.net',
    });

    expect(t1.taskKey).toBeDefined();
    expect(t2.taskKey).toBeDefined();
    expect(t1.taskKey).not.toBe(t2.taskKey);

    const activeThreads = store.listFollowUpThreads(50, 'active');
    expect(activeThreads).toHaveLength(2);
    const summaries = activeThreads.map((t) => t.taskSummary);
    expect(summaries).toContain('Campaign A designs');
    expect(summaries).toContain('Landing page copy');
  });

  it('completing one task leaves the other task active for the same employee', () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const empChatId = '201000000001@s.whatsapp.net';

    const t1 = store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Task 1',
      ceoChatId: 'ceo@s.whatsapp.net',
    });
    const t2 = store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Task 2',
      ceoChatId: 'ceo@s.whatsapp.net',
    });

    // Complete task 1 by its task identity
    const updated = store.updateFollowUpThreadState(t1.taskKey, {
      status: 'completed',
      state: 'completed',
    });
    expect(updated?.status).toBe('completed');

    const active = store.listFollowUpThreads(50, 'active');
    expect(active).toHaveLength(1);
    expect(active[0]?.taskKey).toBe(t2.taskKey);
    expect(active[0]?.taskSummary).toBe('Task 2');

    const completed = store.listFollowUpThreads(50, 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.taskKey).toBe(t1.taskKey);
    expect(completed[0]?.taskSummary).toBe('Task 1');
  });

  it('migrates legacy single-task v4 schema to stable task identity without data loss', () => {
    const dir = testDataDir('exec-mig-v4-to-v5');
    const dbPath = join(dir, 'executive-ceo.sqlite');
    const db = new Database(dbPath);

    // Create a legacy v4 database manually
    db.exec(`
      CREATE TABLE schema_migrations (
        store TEXT NOT NULL,
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL,
        PRIMARY KEY (store, version)
      );
      INSERT INTO schema_migrations VALUES ('executive', 1, 'baseline', 1000);
      INSERT INTO schema_migrations VALUES ('executive', 2, 'reply_routing', 1001);
      INSERT INTO schema_migrations VALUES ('executive', 3, 'mediation_timing', 1002);
      INSERT INTO schema_migrations VALUES ('executive', 4, 'owner_preferences', 1003);

      CREATE TABLE ceo_executive_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        ceo_phone TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'approval',
        auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_start_hour INTEGER NOT NULL DEFAULT 21,
        quiet_end_hour INTEGER NOT NULL DEFAULT 9,
        nudge_intervals_json TEXT NOT NULL DEFAULT '[180,360,60]',
        digest_times_json TEXT NOT NULL DEFAULT '["10:00","18:00"]',
        last_digest_slot TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO ceo_executive_settings (id, ceo_phone, updated_at) VALUES (1, '+201092677269', 1000);

      CREATE TABLE ceo_followup_threads (
        chat_id TEXT PRIMARY KEY,
        employee_name TEXT,
        task_summary TEXT NOT NULL,
        ceo_chat_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        state TEXT NOT NULL DEFAULT 'pending',
        eta_at INTEGER,
        nudge_count INTEGER NOT NULL DEFAULT 0,
        next_nudge_at INTEGER,
        snoozed_until INTEGER,
        blocker_reason TEXT,
        waiting_on_member_id TEXT,
        last_employee_reply_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO ceo_followup_threads (
        chat_id, employee_name, task_summary, ceo_chat_id, status, state, created_at, updated_at
      ) VALUES (
        'legacy_emp@s.whatsapp.net', 'Legacy Employee', 'Important legacy task', 'ceo@s.whatsapp.net', 'active', 'pending', 12345, 12345
      );
    `);
    db.close();

    // Now open CeoExecutiveSettingsStore on that directory to run migration 5
    const store = new CeoExecutiveSettingsStore(dir);
    const threads = store.listFollowUpThreads(50);
    expect(threads).toHaveLength(1);
    expect(threads[0]?.chatId).toBe('legacy_emp@s.whatsapp.net');
    expect(threads[0]?.taskSummary).toBe('Important legacy task');
    expect(threads[0]?.taskKey).toBeDefined();

    // Now adding a second task to that same employee should work
    store.createFollowUpTask({
      chatId: 'legacy_emp@s.whatsapp.net',
      employeeName: 'Legacy Employee',
      taskSummary: 'Second task after migration',
      ceoChatId: 'ceo@s.whatsapp.net',
    });

    const allThreads = store.listFollowUpThreads(50);
    expect(allThreads).toHaveLength(2);
  });

  it('autopilot combines multiple due tasks for the same employee into one consolidated nudge', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({
      autoFollowUpEnabled: true,
      quietStartHour: 23,
      quietEndHour: 1,
      timeZone: 'Africa/Cairo',
      executionMode: 'direct',
    });

    const empChatId = '201000000001@s.whatsapp.net';
    const now = 1700049600000; // 12:00 PM local Cairo time

    // Create 2 tasks that are both due now
    store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Design logo',
      ceoChatId: 'ceo@s.whatsapp.net',
      nextNudgeAt: now - 1000,
    });
    store.createFollowUpTask({
      chatId: empChatId,
      employeeName: 'Ahmed',
      taskSummary: 'Update homepage banner',
      ceoChatId: 'ceo@s.whatsapp.net',
      nextNudgeAt: now - 1000,
    });

    const sentMessages: Array<{ chatId: string; text: string }> = [];
    const autopilot = new FollowUpAutopilot({
      store,
      memoryStore: {
        saveDraft: () => {},
        getDraftOutcome: () => 'waiting',
      },
      sendDirectMessage: async (chatId, text) => {
        sentMessages.push({ chatId, text });
      },
      publishSse: () => {},
    });

    await autopilot.tick(now);

    // Should only send 1 message to the employee consolidating both tasks
    const empMessages = sentMessages.filter((m) => m.chatId === empChatId);
    expect(empMessages).toHaveLength(1);
    expect(empMessages[0]?.text).toContain('Design logo');
    expect(empMessages[0]?.text).toContain('Update homepage banner');
  });
});
