import { describe, expect, it, spyOn } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CeoExecutiveSettingsStore } from '../src/agent/team-coordinator/executive/ceo-settings';
import { ConflictMediator } from '../src/agent/team-coordinator/executive/conflict-mediator';
import { FollowUpAutopilot } from '../src/agent/team-coordinator/executive/followup-autopilot';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

// WA-AUDIT-23 (#264): runtime errors are logged as one JSON line with level and event,
// and never carry the raw error text, which can hold phone numbers or message content.
const phone = '201555000111';
const leakyError = () => new Error(`send to ${phone}@s.whatsapp.net failed: "عايز أرجع الأوردر"`);

function parsedLines(calls: unknown[][]): Array<Record<string, unknown>> {
  return calls.map((call) => {
    expect(call).toHaveLength(1);
    const line = call[0];
    if (typeof line !== 'string') throw new Error('expected one string per log call');
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') throw new Error('expected a JSON object');
    return Object.fromEntries(Object.entries(parsed));
  });
}

describe('structured runtime logging (#264)', () => {
  it('logs an executive escalation failure as JSON without the phone number or message text', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    store.updateSettings({ ceoPhone: '+201092677269', executionMode: 'direct' });
    const thread = store.upsertFollowUpThread({
      chatId: `${phone}@s.whatsapp.net`, employeeName: 'Employee', taskSummary: 'Landing page',
      ceoChatId: '201092677269@s.whatsapp.net'
    });
    const mediator = new ConflictMediator({
      store,
      memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraft: () => undefined },
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ outcome: 'escalate_to_ceo', summary: 'Blocked on design' }) }) }),
      sendDirectMessage: async () => { throw leakyError(); },
      publishSse: () => {}
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mediator.mediate({ thread, employeeMessageText: 'still waiting', peerNameOrRole: 'Design', sourceMessageId: 'msg-1' });
      const lines = parsedLines(warn.mock.calls);
      const escalation = lines.find((line) => line.event === 'executive_conflict_escalation_failed');
      expect(escalation).toEqual({ error: 'Error', level: 'warn', event: 'executive_conflict_escalation_failed' });
      const raw = warn.mock.calls.flat().join('\n');
      expect(raw).not.toContain(phone);
      expect(raw).not.toContain('الأوردر');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a failed follow-up escalation as JSON without the phone number or message text', async () => {
    const store = new CeoExecutiveSettingsStore(':memory:');
    const now = Date.UTC(2026, 11, 11, 7, 30);
    store.updateSettings({ executionMode: 'direct', autoFollowUpEnabled: true, nudgeIntervalsMinutes: [60], digestTimes: ['18:00'], timeZone: 'Africa/Cairo' });
    store.upsertFollowUpThread({
      chatId: `${phone}@s.whatsapp.net`, employeeName: 'Employee', taskSummary: 'Landing page',
      ceoChatId: '201092677269@s.whatsapp.net', nextNudgeAt: now - 1000
    }, now - 60_000);
    store.updateFollowUpThreadState(`${phone}@s.whatsapp.net`, { nudgeCount: 1 }, now - 60_000);
    const autopilot = new FollowUpAutopilot({
      store, memoryStore: { saveDraft: () => {}, getDraftOutcome: () => 'waiting' as const }, publishSse: () => {}, now: () => now,
      sendDirectMessage: async () => { throw leakyError(); },
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await autopilot.tick()).escalated).toBe(1);
      const lines = parsedLines(warn.mock.calls);
      expect(lines).toContainEqual({ error: 'Error', level: 'warn', event: 'executive_escalation_notify_failed' });
      const raw = warn.mock.calls.flat().join('\n');
      expect(raw).not.toContain(phone);
      expect(raw).not.toContain('الأوردر');
    } finally {
      warn.mockRestore();
      store.close();
    }
  });

  it('keeps console calls out of runtime modules except the logger and the CLIs', () => {
    const config: unknown = JSON.parse(readFileSync(join(import.meta.dir, '..', '.oxlintrc.json'), 'utf8'));
    const text = JSON.stringify(config);
    expect(text).toContain('"files":["src/**/*.ts"],"rules":{"no-console":"error"}');
    // The only files allowed to write to the console are the logger itself and the CLIs.
    const allowed = ['src/cli.ts', 'src/cli-capture.ts', 'src/cli-read-commands.ts', 'src/cli-inspect-command.ts', 'src/cli-inspect-dossier.ts', 'src/cli-send-command.ts', 'src/cli-contact-command.ts', 'src/cli-doctor-command.ts', 'src/cli-operations-command.ts', 'src/cli-store-key-command.ts', 'src/cli-voice-samples-command.ts', 'src/mcp/cli.ts', 'src/evaluation-lab/cli.ts', 'src/persistence/postgres/cli.ts', 'src/observability/safe-log.ts'];
    expect(text).toContain(`"files":${JSON.stringify(allowed)},"rules":{"no-console":"off"}`);
    expect(text.split('"no-console":"off"')).toHaveLength(2);
  });

  it('has no console call in runtime source outside the logger and the CLIs', () => {
    const root = join(import.meta.dir, '..');
    const allowed = new Set(['src/cli.ts', 'src/cli-capture.ts', 'src/cli-read-commands.ts', 'src/cli-inspect-command.ts', 'src/cli-inspect-dossier.ts', 'src/cli-send-command.ts', 'src/cli-contact-command.ts', 'src/cli-doctor-command.ts', 'src/cli-operations-command.ts', 'src/cli-store-key-command.ts', 'src/cli-voice-samples-command.ts', 'src/mcp/cli.ts', 'src/evaluation-lab/cli.ts', 'src/persistence/postgres/cli.ts', 'src/observability/safe-log.ts']);
    const offenders = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => `src/${file.split('\\').join('/')}`)
      .filter((file) => !allowed.has(file) && /\bconsole\.(log|warn|error|info|debug)\(/.test(readFileSync(join(root, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
