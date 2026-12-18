import { describe, expect, test } from 'bun:test';
import { buildExecutiveBriefing, decideRoomApproval } from '../../src/agent/team-coordinator/executive/decision-room';
import { classifyEmployeeReply } from '../../src/agent/team-coordinator/executive/reply-classifier';
import type { GeminiClient } from '../../src/ai/gemini-client';
import { llmProviderFromGeminiStub } from '../helpers/fake-llm-provider';

// #262: the decision room gates approvals, and the reply classifier decides what the CEO is told
// about an employee's answer. Both had untested branches; a wrong branch here is a wrong decision.

describe('who may approve in the decision room (#262)', () => {
  const base = {
    roomVerified: true,
    highImpact: false,
    cockpitStepUpVerified: false,
    expectedDigest: 'abc123',
    actualDigest: 'abc123'
  };

  test('approves an ordinary decision from a verified room with a matching digest', () => {
    expect(decideRoomApproval(base)).toEqual({ approved: true, reasonCode: 'approved' });
  });

  test('refuses when the room membership is not verified', () => {
    expect(decideRoomApproval({ ...base, roomVerified: false })).toEqual({
      approved: false,
      reasonCode: 'room_membership_unverified'
    });
  });

  test('refuses a digest that does not match what was approved', () => {
    expect(decideRoomApproval({ ...base, actualDigest: 'abc124' }).reasonCode).toBe('approval_digest_mismatch');
    expect(decideRoomApproval({ ...base, actualDigest: 'abc1234' }).reasonCode).toBe('approval_digest_mismatch');
    expect(decideRoomApproval({ ...base, actualDigest: '' }).reasonCode).toBe('approval_digest_mismatch');
  });

  test('requires the cockpit step-up for a high-impact decision, and accepts it once done', () => {
    expect(decideRoomApproval({ ...base, highImpact: true }).reasonCode).toBe('cockpit_step_up_required');
    expect(decideRoomApproval({ ...base, highImpact: true, cockpitStepUpVerified: true }).approved).toBe(true);
  });

  test('checks membership before the digest, so an outsider learns nothing about the digest', () => {
    expect(decideRoomApproval({ ...base, roomVerified: false, actualDigest: 'wrong' }).reasonCode).toBe('room_membership_unverified');
  });
});

describe('the executive briefing (#262)', () => {
  const base = {
    roomVerified: true,
    cutoffAt: 1_700_000_000_000,
    verifiedCompletedCount: 3,
    claimedCount: 2,
    unknownCount: 1,
    decisionsRequired: 4
  };

  test('carries the counts when the room is verified', () => {
    expect(buildExecutiveBriefing(base)).toEqual({
      allowed: true,
      reasonCode: 'briefing_ready',
      cutoffAt: base.cutoffAt,
      summary: { verifiedCompletedCount: 3, claimedCount: 2, unknownCount: 1, decisionsRequired: 4 }
    });
  });

  test('withholds the summary from an unverified room, keeping the cutoff it was asked about', () => {
    const result = buildExecutiveBriefing({ ...base, roomVerified: false });
    expect(result.allowed).toBe(false);
    expect(result.reasonCode).toBe('room_membership_unverified');
    expect(result.cutoffAt).toBe(base.cutoffAt);
    expect(result.summary).toBeUndefined();
  });
});

function model(answer: unknown) {
  return { generateContent: async () => ({ text: JSON.stringify(answer) }) } as Pick<GeminiClient, 'generateContent'>;
}

describe('reading an employee reply (#262)', () => {
  const input = {
    employeeLabel: 'Sara',
    taskSummary: 'campaign brief',
    messageText: 'any news?',
    rosterNames: ['Sara', 'Omar'],
    ceoLanguage: 'Arabic'
  };

  test('marks a reply with no task news, and keeps a question to the CEO', async () => {
    const noNews = await classifyEmployeeReply(llmProviderFromGeminiStub(model({ intent: 'general_update', taskNews: false })), input);
    expect(noNews).toMatchObject({ intent: 'general_update', noTaskNews: true, ceoSummary: null });

    const asks = await classifyEmployeeReply(llmProviderFromGeminiStub(model({
      intent: 'general_update',
      taskNews: true,
      asksCeo: true,
      ceoSummary: 'Sara asks whether five days is acceptable.'
    })), input);
    expect(asks.asksCeo).toBe(true);
    expect(asks.noTaskNews).toBeUndefined();
    expect(asks.ceoSummary).toBe('Sara asks whether five days is acceptable.');
  });

  test('trims the CEO summary and drops one that is only whitespace', async () => {
    const trimmed = await classifyEmployeeReply(llmProviderFromGeminiStub(model({ intent: 'done', ceoSummary: `  ${'x'.repeat(400)}  ` })), input);
    expect(trimmed.ceoSummary?.length).toBe(280);
    const blank = await classifyEmployeeReply(llmProviderFromGeminiStub(model({ intent: 'done', ceoSummary: '   ' })), input);
    expect(blank.ceoSummary).toBeNull();
  });

  test('reports an unreadable reply when the model answers outside the contract', async () => {
    const broken = await classifyEmployeeReply(llmProviderFromGeminiStub({ generateContent: async () => ({ text: 'not json' }) }), input);
    expect(broken.unreadable).toBe(true);
    expect(broken.intent).toBe('general_update');

    const unknownIntent = await classifyEmployeeReply(llmProviderFromGeminiStub(model({ intent: 'celebrating', taskNews: true })), input);
    expect(unknownIntent.unreadable).toBe(true);
  });
});
