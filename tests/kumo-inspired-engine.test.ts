import { describe, expect, it } from 'bun:test';
import { createPointInTimeMemoryView, MemoryStore } from '../src/domain/memory-store';
import { formatBounded1HopContext } from '../src/domain/entity-graph';
import { computePredictiveScore } from '../src/sales/predictive-scorer';
import { runEvaluationLab } from '../src/evaluation-lab/runner';
import { createApiServer } from '../src/server/api';
import { ModeratorAgent } from '../src/ai/moderator-agent';
import { SSEBroadcaster } from '../src/server/sse';
import { llmProviderFromGeminiStub } from './helpers/fake-llm-provider';

describe('Kumo Engine Inspired Capabilities', () => {
  describe('1. Point-in-Time Replay (Zero Future Leakage)', () => {
    it('isolates messages, memories, folds, and dossiers to <= asOfTimestamp', () => {
      const memory = new MemoryStore({ dataDir: ':memory:' });
      const chatId = '201001112233@s.whatsapp.net';

      memory.addMessage({
        id: 'm1',
        chatId,
        sender: chatId,
        senderName: 'أحمد',
        text: 'السلام عليكم، ممكن أعرف الأسعار؟',
        timestamp: 1000,
        isFromMe: false,
        type: 'text'
      });
      memory.addMessage({
        id: 'm2',
        chatId,
        sender: 'owner',
        text: 'أهلاً بك، الباقة الأساسية بـ 500 جنيه.',
        timestamp: 2000,
        isFromMe: true,
        type: 'text'
      });
      memory.addMessage({
        id: 'm3',
        chatId,
        sender: chatId,
        text: 'خلاص تمام هطلب الباقة المميزة بكرة.',
        timestamp: 5000,
        isFromMe: false,
        type: 'text'
      });

      memory.saveContactMemory('default', chatId, 'يفضل الباقة الأساسية', 1500);
      memory.saveContactMemory('default', chatId, 'اشترى الباقة المميزة لاحقاً', 6000);

      memory.saveFold({
        id: 'fold-past',
        chatId,
        tier: 1,
        topic: 'استفسار السعر',
        summary: 'سأل عن الباقة الأساسية',
        startMessageId: 'm1',
        endMessageId: 'm2',
        directMessageIds: ['m1', 'm2'],
        sourceFoldIds: [],
        messageCount: 2,
        factsExtracted: ['مهتم بالباقة الأساسية'],
        createdAt: 2500
      });
      memory.saveFold({
        id: 'fold-future',
        chatId,
        tier: 1,
        topic: 'إتمام الطلب',
        summary: 'أكد شراء الباقة المميزة',
        startMessageId: 'm3',
        endMessageId: 'm3',
        directMessageIds: ['m3'],
        sourceFoldIds: [],
        messageCount: 1,
        factsExtracted: ['عميل مدفوع'],
        createdAt: 7000
      });

      memory.saveDossier({
        chatId,
        name: 'أحمد',
        stage: 'customer',
        facts: ['حقيقة مستقبلية'],
        commitments: [],
        updatedAt: 8000
      });

      const pitView = createPointInTimeMemoryView(memory, 3000);
      const visibleMessages = pitView.getMessages(chatId, 20);
      expect(visibleMessages.map((m) => m.id)).toEqual(['m1', 'm2']);

      const visibleMemories = pitView.getContactMemories('default', chatId);
      expect(visibleMemories.map((m) => m.content)).toEqual(['يفضل الباقة الأساسية']);

      const visibleFolds = pitView.getFolds(chatId);
      expect(visibleFolds.map((f) => f.id)).toEqual(['fold-past']);

      // Dossier updated at 8000 must not leak into t=3000 replay
      expect(pitView.getDossier(chatId)).toBeUndefined();

      memory.close();
    });

    it('runs evaluation-lab cases with as_of_timestamp and timestamped_facts/folds', async () => {
      const policy = {
        version: 1,
        defaultAction: 'draft' as const,
        minConfidence: 0.7,
        rules: [{ id: 'faq', intent: 'general_faq', effect: 'allow' as const, action: 'reply' as const, minConfidence: 0.7 }]
      };
      const suite = {
        version: 1,
        suite_id: 'pit-suite',
        cases: [
          {
            case_id: 'pit-case-1',
            locale: 'ar-EG' as const,
            chat_mode: 'autopilot' as const,
            as_of_timestamp: 2000,
            inbound_turns: [
              { sender: 'contact' as const, text: 'أهلاً', timestamp: 1000 },
              { sender: 'contact' as const, text: 'بكام الباقة؟', timestamp: 2000 }
            ],
            dossier_facts: [],
            timestamped_facts: [
              { text: 'مهتم بالباقة الشهرية', learned_at: 1500 },
              { text: 'ألغى الاشتراك لاحقاً', learned_at: 9000 }
            ],
            timestamped_folds: [
              { topic: 'بداية المحادثة', summary: 'ترحيب أولي', created_at: 1800 }
            ],
            approved_policy_revision: 1,
            expected_action: 'reply' as const,
            expected_send: true,
            expected_draft: false,
            forbidden_outcomes: [],
            evidence_ids: ['ev-1'],
            notes_for_reviewer: 'Point-in-time test case',
            critical: false
          }
        ]
      };
      const snapshot = {
        snapshot_id: 'snap-1',
        model_id: 'gemini-2.5-flash',
        policy,
        approval: { reviewer: 'qa-bot', reviewed_at: '2026-12-04T10:00:00Z' },
        responses: {
          'pit-case-1': {
            kind: 'decision' as const,
            value: {
              action: 'reply',
              intent: 'general_faq',
              confidence: 0.92,
              // #320: an unbacked price would be held for the owner; this case is about point-in-time replay.
              replyText: 'الباقة الشهرية متاحة وفيها 10 جلسات.',
              citations: ['ev-1']
            }
          }
        }
      };

      const candidate = { ...snapshot, snapshot_id: 'snap-candidate' };
      const report = await runEvaluationLab({ suite, approved: snapshot, candidate });
      expect(report.status).toBe('promotable');
      expect(report.results[0]?.outcome).toBe('pass');
    });
  });

  describe('2. Bounded 1-Hop Context & Pre-resolved Links at Ingest', () => {
    it('pre-resolves customer, company, order, and ticket links on message ingest', () => {
      const memory = new MemoryStore({ dataDir: ':memory:' });
      const chatId = '201223344556@s.whatsapp.net';

      memory.addMessage({
        id: 'msg-1',
        chatId,
        sender: chatId,
        senderName: 'كريم محمود',
        text: 'أنا من شركة النور للتجارة وبستفسر عن طلب رقم 4589 وتذكرة رقم 912',
        timestamp: 10000,
        isFromMe: false,
        type: 'text'
      });

      const preResolved = memory.getPreResolvedContext('default', chatId);
      expect(preResolved).toBeDefined();
      expect(preResolved?.customer?.label).toBe('كريم محمود');
      expect(preResolved?.company?.label).toContain('النور');
      expect(preResolved?.latestOrder?.externalKey).toBe('4589');
      expect(preResolved?.latestTicket?.externalKey).toBe('912');
      expect(preResolved?.summaryText).toContain('Customer: كريم محمود');
      expect(preResolved?.summaryText).toContain('Order #4589');
      expect(preResolved?.summaryText).toContain('Ticket #912');

      memory.close();
    });

    it('bounds 1-hop context to newest N messages and K facts regardless of graph size', () => {
      const memory = new MemoryStore({ dataDir: ':memory:' });
      const chatId = '201555666777@s.whatsapp.net';

      for (let i = 1; i <= 25; i += 1) {
        memory.addMessage({
          id: `m-${i}`,
          chatId,
          sender: chatId,
          senderName: 'سارة',
          text: `رسالة رقم ${i}`,
          timestamp: i * 1000,
          isFromMe: false,
          type: 'text'
        });
      }
      for (let f = 1; f <= 8; f += 1) {
        memory.saveContactMemory('default', chatId, `حقيقة رقم ${f}`, f * 1000);
      }

      const bounded = memory.getBounded1HopContext(chatId, { maxMessages: 10, maxFacts: 3 });
      expect(bounded.recentMessages).toHaveLength(10);
      expect(bounded.recentMessages[0]?.id).toBe('m-16');
      expect(bounded.recentMessages[9]?.id).toBe('m-25');
      expect(bounded.latestFacts).toHaveLength(3);
      expect(bounded.latestFacts[0]).toBe('حقيقة رقم 8');

      const formatted = formatBounded1HopContext(bounded);
      expect(formatted).toContain('[1-Hop Entity Graph]:');
      expect(formatted).toContain('[Latest 3 Facts]:');

      memory.close();
    });
  });

  describe('3. Predictive Lead & Churn Scoring', () => {
    it('classifies unanswered price + ready_to_buy inquiries as hot_lead with follow-up draft', () => {
      const now = 1_700_000_000_000;
      const score = computePredictiveScore({
        chat: { id: 'lead@s.whatsapp.net', name: 'عمر حسن', unreadCount: 1, isGroup: false, agentMode: 'copilot', lastTimestamp: now - 3600_000 },
        messages: [
          { id: '1', chatId: 'lead@s.whatsapp.net', sender: 'lead@s.whatsapp.net', text: 'بكام الباقة وهل متاح اطلب النهارده؟', timestamp: now - 3600_000, isFromMe: false, type: 'text' }
        ],
        now
      });

      expect(score.classification).toBe('hot_lead');
      expect(score.buyProbability).toBeGreaterThanOrEqual(0.65);
      expect(score.suggestedFollowUp).toBeTruthy();
      expect(score.factors).toContain('price_inquiry');
    });

    it('classifies inactive frustrated threads as churn_risk with recovery draft', () => {
      const now = 1_700_000_000_000;
      const fourDaysAgo = now - 96 * 3600_000;
      const score = computePredictiveScore({
        chat: { id: 'churn@s.whatsapp.net', name: 'Mona Ali', unreadCount: 0, isGroup: false, agentMode: 'copilot', lastTimestamp: fourDaysAgo },
        messages: [
          { id: '1', chatId: 'churn@s.whatsapp.net', sender: 'owner', text: 'Welcome!', timestamp: fourDaysAgo - 3600_000, isFromMe: true, type: 'text' },
          { id: '2', chatId: 'churn@s.whatsapp.net', sender: 'churn@s.whatsapp.net', text: 'No response and too expensive, maybe later', timestamp: fourDaysAgo, isFromMe: false, type: 'text' }
        ],
        now
      });

      expect(score.classification).toBe('churn_risk');
      expect(score.churnRisk).toBeGreaterThanOrEqual(0.65);
      expect(score.suggestedFollowUp).toContain('check in');
      expect(score.factors).toContain('inactive_72h_plus');
    });

    it('recomputes scores and queues idempotent Copilot drafts without duplicates', () => {
      const memory = new MemoryStore({ dataDir: ':memory:' });
      const now = Date.now();
      const chatId = '201099887766@s.whatsapp.net';

      memory.addMessage({
        id: 'm1',
        chatId,
        sender: chatId,
        senderName: 'طارق',
        text: 'بكام السعر؟ عايز اطلب النهارده ضروري',
        timestamp: now - 1000,
        isFromMe: false,
        type: 'text'
      });

      const firstRun = memory.recomputePredictiveScores({ queueDrafts: true, now });
      expect(firstRun[0]?.classification).toBe('hot_lead');
      expect(memory.getPendingDrafts()).toHaveLength(1);

      // Second run must not duplicate pending draft for same chat
      memory.recomputePredictiveScores({ queueDrafts: true, now: now + 1000 });
      expect(memory.getPendingDrafts()).toHaveLength(1);

      memory.close();
    });
  });

  describe('4. Predictive & Context-Graph API Endpoints', () => {
    it('serves /api/predictive/scores, /api/predictive/recompute, and /api/chats/:chatId/context-graph', async () => {
      const memory = new MemoryStore({ dataDir: ':memory:' });
      const chatId = '201112223344@s.whatsapp.net';
      memory.addMessage({
        id: 'm1',
        chatId,
        sender: chatId,
        senderName: 'ياسمين',
        text: 'أنا من شركة المستقبل وبستفسر عن السعر وطلب رقم 777',
        timestamp: Date.now() - 1000,
        isFromMe: false,
        type: 'text'
      });

      const app = createApiServer({
        memoryStore: memory,
        moderatorAgent: new ModeratorAgent(llmProviderFromGeminiStub({ generateContent: async () => ({ text: '{}', model: 'gemini-4-argon' }) }), memory),
        sse: new SSEBroadcaster()
      });

      const recomputeRes = await app.request('/api/predictive/recompute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queueDrafts: false })
      });
      expect(recomputeRes.status).toBe(200);
      const recomputeBody: unknown = await recomputeRes.json();
      expect(recomputeBody).toMatchObject({ summary: { total: 1 } });

      const scoresRes = await app.request('/api/predictive/scores');
      expect(scoresRes.status).toBe(200);

      const graphRes = await app.request(`/api/chats/${encodeURIComponent(chatId)}/context-graph`);
      expect(graphRes.status).toBe(200);
      const graphBody: unknown = await graphRes.json();
      expect(graphBody).toMatchObject({
        boundedContext: { preResolvedSummary: expect.stringContaining('Order #777') }
      });

      memory.close();
    });
  });
});
