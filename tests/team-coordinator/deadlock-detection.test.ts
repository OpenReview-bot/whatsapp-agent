import { describe, expect, it } from 'bun:test';
import { CeoExecutiveSettingsStore } from '../../src/agent/team-coordinator/executive/ceo-settings';
import { CeoCommandHandler } from '../../src/agent/team-coordinator/executive/ceo-command-handler';
import { TeamConsensusEngine } from '../../src/agent/team-coordinator/executive/team-consensus-engine';
import type { ChatMessage } from '../../src/domain/types';
import type { TaskClaimRecord } from '../../src/agent/task-switch-engine';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

const CEO = '201000000009@s.whatsapp.net';
const NOUR = '201000000001@s.whatsapp.net';
const SARA = '201000000002@s.whatsapp.net';

function employeeReply(chatId: string, text: string): ChatMessage {
  return { id: `m-${crypto.randomUUID()}`, chatId, sender: chatId, text, timestamp: Date.now(), isFromMe: false, type: 'text' };
}

/** Each employee says they are waiting on a teammate, through the CEO handler as in production. */
async function waitsRecordedByHandler(waits: Array<{ chatId: string; peer: string }>) {
  const store = new CeoExecutiveSettingsStore(':memory:');
  store.updateSettings({ ceoPhone: '+201000000009' });
  store.upsertRosterMember({ name: 'Nour', role: 'Design', phone: '+201000000001' });
  store.upsertRosterMember({ name: 'Sara', role: 'Copy', phone: '+201000000002' });
  for (const chatId of [NOUR, SARA]) store.upsertFollowUpThread({ chatId, employeeName: null, taskSummary: 'Launch page', ceoChatId: CEO });
  for (const { chatId, peer } of waits) {
    const handler = new CeoCommandHandler({
      store,
      memoryStore: { getMessages: () => [], saveDraft: () => {}, getDraftOutcome: () => 'waiting', getChat: () => undefined, saveChat: () => {} },
      provider: llmProviderFromGeminiStub({ generateContent: async () => ({ text: JSON.stringify({ intent: 'waiting_on_peer', peerNameOrRole: peer }) }) }),
      sendDirectMessage: async () => {},
      publishSse: () => {},
    });
    await handler.tryHandle(employeeReply(chatId, `waiting on ${peer}`));
  }
  return store;
}

describe('circular-wait detection on waits recorded by the CEO handler', () => {
  it('reports one circular wait when two employees wait on each other', async () => {
    const store = await waitsRecordedByHandler([{ chatId: NOUR, peer: 'Sara' }, { chatId: SARA, peer: 'Nour' }]);
    const consensus = new TeamConsensusEngine({ dbPath: ':memory:' });
    try {
      const reports = consensus.detectDeadlocks(store.listFollowUpThreads(500, 'active'), store.listRoster());
      expect(reports).toEqual([expect.objectContaining({ kind: 'circular_wait', involvedChatIds: expect.arrayContaining([NOUR, SARA]) })]);
    } finally {
      consensus.close();
      store.close();
    }
  });

  it('never records an employee as waiting on themselves', async () => {
    // "Design" is Nour's own role, so a loose match would point the wait back at Nour.
    const store = await waitsRecordedByHandler([{ chatId: NOUR, peer: 'Design' }]);
    const consensus = new TeamConsensusEngine({ dbPath: ':memory:' });
    try {
      expect(store.getFollowUpThread(NOUR)?.waitingOnMemberId).toBeNull();
      expect(consensus.detectDeadlocks(store.listFollowUpThreads(500, 'active'), store.listRoster())).toEqual([]);
    } finally {
      consensus.close();
      store.close();
    }
  });

  it('reports nothing for a one-sided wait', async () => {
    const store = await waitsRecordedByHandler([{ chatId: NOUR, peer: 'Sara' }]);
    const consensus = new TeamConsensusEngine({ dbPath: ':memory:' });
    try {
      expect(consensus.detectDeadlocks(store.listFollowUpThreads(500, 'active'), store.listRoster())).toEqual([]);
    } finally {
      consensus.close();
      store.close();
    }
  });
});

function claim(id: string, assigneeId: string): TaskClaimRecord {
  return {
    id, brandId: 'default', title: id, description: '', chatId: null, assigneeId, assigneeName: 'Sara',
    status: 'active', priority: 'normal', requiredCapabilities: [], stealReason: null, checkpoint: null, createdAt: 1, updatedAt: 1,
  };
}

describe('overload detection', () => {
  it('counts a member\'s claims together whether they name the member or the chat', () => {
    const consensus = new TeamConsensusEngine({ dbPath: ':memory:' });
    try {
      const roster = [{ id: 'member_201000000002', chatId: SARA }];
      const claims = [claim('t1', 'member_201000000002'), claim('t2', 'member_201000000002'), claim('t3', SARA), claim('t4', SARA)];
      expect(consensus.detectDeadlocks([], roster, claims)).toEqual([
        expect.objectContaining({ kind: 'overload_bottleneck', involvedChatIds: [SARA] }),
      ]);
    } finally {
      consensus.close();
    }
  });
});
