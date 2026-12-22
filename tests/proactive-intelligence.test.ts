import { describe, expect, test } from 'bun:test';
import {
  classifyCommitmentParty,
  createDefaultProactiveEligibility,
  detectProactiveOpportunities,
  inferCommitmentDueAt,
  isHoldoutContact,
  rankOpportunities,
} from '../src/agent/proactive-detectors';
import { ProactiveIntelligenceStore } from '../src/agent/proactive-intelligence-store';
import { ProactiveCoordinator } from '../src/agent/proactive-coordinator';
import { JepaWorldModel } from '../src/ai/jepa-world-model';
import {
  deriveConversationGoalState,
  evaluatePreDecisionWorldGate,
  formatOwnerMorningBriefText,
  selectPlaybookVariant,
} from '../src/ai/proactive-intelligence';
import type { AgentDraft, ChatSummary } from '../src/domain/types';

describe('Proactive Intelligence & Commitment Tracker', () => {
  test('CommitmentTracker upserts idempotently and resolves customer commitments on inbound reply', () => {
    const store = new ProactiveIntelligenceStore({ dbPath: ':memory:' });
    const now = 1_700_000_000_000;

    const c1 = store.upsertCommitment({
      brandId: 'b1',
      chatId: '201001112233@s.whatsapp.net',
      contactId: '201001112233@s.whatsapp.net',
      party: classifyCommitmentParty('هستشير جوزي وهرد عليكم بكرة', false),
      description: 'هستشير جوزي وهرد عليكم بكرة',
      ...inferCommitmentDueAt('هستشير جوزي وهرد عليكم بكرة', now),
      now,
    });
    expect(c1.party).toBe('customer');
    expect(c1.dueInferred).toBe(false);

    // Re-upserting the same normalized description must reuse the same deterministic ID
    const c1Dup = store.upsertCommitment({
      brandId: 'b1',
      chatId: '201001112233@s.whatsapp.net',
      contactId: '201001112233@s.whatsapp.net',
      party: 'customer',
      description: '  هستشير جوزي وهرد عليكم بكرة  ',
      dueAt: now + 86_400_000,
      dueInferred: false,
      now: now + 1000,
    });
    expect(c1Dup.id).toBe(c1.id);
    expect(store.listOpenCommitments('b1')).toHaveLength(1);

    const resolved = store.resolveCustomerCommitmentsOnInbound('b1', '201001112233@s.whatsapp.net', false, now + 5000);
    expect(resolved).toBe(1);
    expect(store.listOpenCommitments('b1')).toHaveLength(0);
    expect(store.getCommitmentMetrics('b1', now + 5000).promiseKeptRate).toBe(1);

    store.close();
  });

  test('Detectors find proposals, reservations, orders, and commitments while excluding groups and staff', () => {
    const now = 1_700_000_000_000;
    const hour = 3_600_000;
    const day = 24 * hour;

    const chatsById = new Map<string, ChatSummary>([
      ['201000000001@s.whatsapp.net', { id: '201000000001@s.whatsapp.net', name: 'أحمد', unreadCount: 0, isGroup: false, agentMode: 'copilot', lastTimestamp: now - 30 * hour }],
      ['120363000000000@g.us', { id: '120363000000000@g.us', name: 'Group', unreadCount: 0, isGroup: true, agentMode: 'copilot', lastTimestamp: now - 30 * hour }],
      ['201099999999@s.whatsapp.net', { id: '201099999999@s.whatsapp.net', name: 'Staff', unreadCount: 0, isGroup: false, agentMode: 'copilot', lastTimestamp: now - 30 * hour }],
    ]);

    const candidates = detectProactiveOpportunities({
      brandId: 'b1',
      now,
      chatsById,
      isExcludedChat: (id) => id === '201099999999@s.whatsapp.net',
      proposals: [
        {
          id: 'p1',
          brandId: 'b1',
          chatId: '201000000001@s.whatsapp.net',
          number: '2026-0001',
          year: 2026,
          version: 1,
          status: 'sent',
          pricingStatus: 'priced',
          currency: 'EGP',
          totalCents: 250_000,
          createdAt: now - 30 * hour,
          updatedAt: now - 30 * hour,
          items: [],
        },
        {
          id: 'p_group',
          brandId: 'b1',
          chatId: '120363000000000@g.us',
          number: '2026-0002',
          year: 2026,
          version: 1,
          status: 'sent',
          pricingStatus: 'priced',
          currency: 'EGP',
          totalCents: 100_000,
          createdAt: now - 30 * hour,
          updatedAt: now - 30 * hour,
          items: [],
        },
      ],
      reservations: [
        {
          id: 'r1',
          brandId: 'b1',
          providerId: 'prov1',
          serviceId: 'srv1',
          contactId: '201000000002@s.whatsapp.net',
          startMs: now + 3 * hour,
          endMs: now + 4 * hour,
          bufferBeforeMin: 0,
          bufferAfterMin: 0,
          holdExpiresAtMs: now + hour,
          status: 'confirmed',
          syncState: 'synced',
          externalEventId: 'ext-1',
          syncAttempts: 0,
          outcomeAtMs: null,
          meetingState: 'created',
          meetingUrl: 'https://meet.google.com/reminder-link',
        },
      ],
      orders: [
        {
          id: 'o1',
          brandId: 'b1',
          provider: 'shopify',
          externalId: '1042',
          chatId: '201099999999@s.whatsapp.net', // staff excluded
          status: 'fulfilled',
          totalCents: 50_000,
          currency: 'EGP',
          items: [],
          parked: false,
          createdAt: now - 5 * day,
          updatedAt: now - 4 * day,
        },
      ],
    });

    expect(candidates.map((c) => c.kind)).toEqual(['proposal_unanswered', 'reservation_upcoming']);
    // #461: the reminder carries the Meet join link when one was created.
    expect(candidates.find((c) => c.kind === 'reservation_upcoming')?.suggestedMessage)
      .toContain('https://meet.google.com/reminder-link');
    expect(candidates.some((c) => c.chatId.endsWith('@g.us'))).toBe(false);
    expect(candidates.some((c) => c.chatId === '201099999999@s.whatsapp.net')).toBe(false);
  });

  test('Ranker enforces weekly frequency caps and deterministic holdout', () => {
    const store = new ProactiveIntelligenceStore({ dbPath: ':memory:' });
    const now = 1_700_000_000_000;
    store.setPlaybookConfig('b1', 'proposal_unanswered', 'copilot', 1, now);

    const opp1 = store.upsertOpportunity({
      brandId: 'b1',
      kind: 'proposal_unanswered',
      chatId: 'c1@s.whatsapp.net',
      contactId: 'c1@s.whatsapp.net',
      sourceRef: 'p1',
      title: 'P1',
      reason: 'stale',
      suggestedMessage: 'Hello',
      estimatedValue: 500,
      priorityScore: 80,
      dueAt: now,
      expiresAt: now + 86_400_000,
      now,
    });
    const opp2 = store.upsertOpportunity({
      brandId: 'b1',
      kind: 'proposal_unanswered',
      chatId: 'c1@s.whatsapp.net',
      contactId: 'c1@s.whatsapp.net',
      sourceRef: 'p2',
      title: 'P2',
      reason: 'stale',
      suggestedMessage: 'Hello 2',
      estimatedValue: 900,
      priorityScore: 90,
      dueAt: now,
      expiresAt: now + 86_400_000,
      now,
    });

    // Before outreach: both eligible (assuming not in holdout)
    expect(rankOpportunities(store, 'b1', [opp1, opp2], { now, holdoutPct: 0 })).toHaveLength(2);

    // Transition opp1 to drafted -> hits weeklyCap of 1
    store.transitionOpportunity(opp1.id, 'drafted', {}, now);
    expect(rankOpportunities(store, 'b1', [opp2], { now, holdoutPct: 0 })).toHaveLength(0);

    // Holdout is deterministic
    expect(isHoldoutContact('c1@s.whatsapp.net', 10)).toBe(isHoldoutContact('c1@s.whatsapp.net', 10));
    store.close();
  });

  test('Pre-Decision World Model Gate downgrades risky reply to draft and never upgrades draft to reply', () => {
    const worldModel = new JepaWorldModel();
    const risky = evaluatePreDecisionWorldGate({
      worldModel,
      messages: [{ isFromMe: false, text: 'I want a refund immediately!', timestamp: Date.now() }],
      intent: 'complaint',
      inboundText: 'I want a refund immediately!',
      confidence: 0.4,
      proposedAction: 'reply',
      overrideThreshold: 0.35,
    });
    expect(risky.downgraded).toBe(true);
    expect(risky.action).toBe('draft');

    // Never upgrades draft to reply
    const keptDraft = evaluatePreDecisionWorldGate({
      worldModel,
      messages: [{ isFromMe: false, text: 'hi', timestamp: Date.now() }],
      intent: 'greeting',
      inboundText: 'hi',
      confidence: 0.99,
      proposedAction: 'draft',
    });
    expect(keptDraft.downgraded).toBe(false);
    expect(keptDraft.action).toBe('draft');

    const goalState = deriveConversationGoalState({
      dossier: { stage: 'lead', facts: [], commitments: [] },
    });
    expect(goalState.missingSlots).toContain('customer_need');
  });

  test('ProactiveCoordinator sweep creates copilot drafts, updates bandit stats, and formats Morning Brief', async () => {
    const store = new ProactiveIntelligenceStore({ dbPath: ':memory:' });
    const now = 1_700_000_000_000;
    const savedDrafts: AgentDraft[] = [];
    const chats: ChatSummary[] = [{ id: 'cust1@s.whatsapp.net', name: 'Mona', lastTimestamp: now - 48 * 3_600_000, unreadCount: 1, isGroup: false, agentMode: 'copilot' }];

    const coordinator = new ProactiveCoordinator({
      brandId: 'b1',
      store,
      memoryStore: {
        listChats: () => chats,
        getPendingDrafts: () => savedDrafts.filter((d) => d.status === 'pending'),
        saveDraft: (d) => { savedDrafts.push(d); },
        getChat: (id) => chats.find((c) => c.id === id),
      },
      proposals: {
        listProposals: () => [
          {
            id: 'prop-1',
            brandId: 'b1',
            chatId: 'cust1@s.whatsapp.net',
            number: '2026-0099',
            year: 2026,
            version: 1,
            status: 'sent',
            pricingStatus: 'priced',
            currency: 'EGP',
            totalCents: 300_000,
            createdAt: now - 48 * 3_600_000,
            updatedAt: now - 48 * 3_600_000,
            items: [],
          },
        ],
      },
    });

    const sweep = await coordinator.runSweep(now);
    expect(sweep.detectedCount).toBe(1);
    expect(sweep.draftedCount + sweep.scheduledCount).toBeLessThanOrEqual(1);

    const overview = coordinator.getOverview(now);
    const briefText = formatOwnerMorningBriefText(overview.morningBrief, 'ar');
    expect(briefText).toContain('ملخص الصباح الذكي');

    const chosen = selectPlaybookVariant(store, 'b1', 'proposal_unanswered', ['default', 'value_reminder'], () => 0.5);
    expect(['default', 'value_reminder']).toContain(chosen);

    store.close();
  });

  test('createDefaultProactiveEligibility fails closed without template approval and verifies live relevance', async () => {
    const store = new ProactiveIntelligenceStore({ dbPath: ':memory:' });
    const now = 1_700_000_000_000;
    const opp = store.upsertOpportunity({
      brandId: 'b1',
      kind: 'proposal_unanswered',
      chatId: 'c1@s.whatsapp.net',
      contactId: 'c1',
      sourceRef: 'p1',
      title: 'P1',
      reason: 'stale',
      suggestedMessage: 'Hello',
      dueAt: now,
      expiresAt: now + 3_600_000,
      now,
    });

    const checkNoTemplate = createDefaultProactiveEligibility({
      brandId: 'b1',
      intelligenceStore: store,
      getContactMeta: () => ({ contactJid: 'c1@s.whatsapp.net', optedInAtMs: now - 1000, templateApproved: false }),
    });
    const res1 = await checkNoTemplate(
      { triggerId: 't1', brandId: 'b1', contactId: 'c1', reason: 'stale', dueAt: now, sourceWorkflowId: opp.id, status: 'scheduled' },
      now
    );
    expect(res1.optIn).toBe(false);
    expect(res1.templateApproved).toBe(false);

    const checkApproved = createDefaultProactiveEligibility({
      brandId: 'b1',
      intelligenceStore: store,
      getContactMeta: () => ({
        contactJid: 'c1@s.whatsapp.net',
        optedInAtMs: now - 1000,
        templateApproved: true,
        templateName: 'proposal_followup_ar',
      }),
    });
    const res2 = await checkApproved(
      { triggerId: 't1', brandId: 'b1', contactId: 'c1', reason: 'stale', dueAt: now, sourceWorkflowId: opp.id, status: 'scheduled' },
      now
    );
    expect(res2.optIn).toBe(true);
    expect(res2.templateApproved).toBe(true);
    expect(res2.relevance?.relevant).toBe(true);

    store.close();
  });
});
