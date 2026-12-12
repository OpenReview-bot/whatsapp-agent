import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { PredictiveScoreStore, computePredictiveScore } from '../src/sales/predictive-scorer';
import type { ChatMessage } from '../src/domain/types';

const NOW = 1_700_000_000_000;
const CHAT_ID = 'customer@s.whatsapp.net';

function scoreOne(text: string, hoursAgo = 1) {
  const timestamp = NOW - hoursAgo * 3_600_000;
  const messages: ChatMessage[] = [
    { id: 'agent', chatId: CHAT_ID, sender: 'owner', text: 'أهلا بيك', timestamp: timestamp - 60_000, isFromMe: true, type: 'text' },
    { id: 'customer', chatId: CHAT_ID, sender: CHAT_ID, text, timestamp, isFromMe: false, type: 'text' }
  ];
  return computePredictiveScore({
    chat: { id: CHAT_ID, name: 'عميل', unreadCount: 1, isGroup: false, agentMode: 'copilot', lastTimestamp: timestamp },
    messages,
    now: NOW
  });
}

describe('predictive scorer: signed evidence from the #293 reproduction cases', () => {
  it('does not add churn risk to a buyer asking about warranty and returns', () => {
    const score = scoreOne('المنتج ده عليه ضمان؟ ولو معجبنيش فيه استرجاع؟');

    expect(score.churnRisk).toBeLessThanOrEqual(0.1);
    expect(score.factors).not.toContain('objection_trust_concern');
    expect(score.factors).toContain('active_evaluation');
  });

  it('reads an Egyptian polite withdrawal as churn evidence', () => {
    const score = scoreOne('تمام براحتكم خالص');

    expect(score.churnRisk).toBeGreaterThan(0.1);
    expect(score.factors).toContain('hesitation_or_ghosting');
    expect(score.evidence?.some((entry) => entry.label === 'churn' && entry.sign === 1)).toBe(true);
  });

  it('reads a Gulf deferral as churn evidence', () => {
    const score = scoreOne('يعطيك العافية، بشوف وأرد لك');

    expect(score.churnRisk).toBeGreaterThan(0.1);
    expect(score.factors).toContain('hesitation_or_ghosting');
    expect(score.evidence?.find((entry) => entry.label === 'churn')?.dialect).toBe('gulf');
  });

  it('keeps an angry customer who is ordering as a hot lead', () => {
    const score = scoreOne('انتو اتأخرتوا جدا في الرد! بكام الشحن لمدينة نصر؟ عايز اطلب النهارده');

    expect(score.classification).toBe('hot_lead');
    expect(score.factors).toContain('ready_to_buy_signal');
    expect(score.factors).toContain('frustration_detected');
  });

  it('turns a negated purchase phrase into withdrawal evidence', () => {
    const score = scoreOne('لا خلاص مش عايز اطلب');

    expect(score.factors).not.toContain('ready_to_buy_signal');
    expect(score.churnRisk).toBeGreaterThan(score.buyProbability);
  });

  it('counts a warranty complaint as a concern, not as evaluation', () => {
    const score = scoreOne('انتو نصابين والضمان ده كلام فاضي');

    expect(score.factors).not.toContain('active_evaluation');
    expect(score.churnRisk).toBeGreaterThan(0.5);
  });

  it('does not wait on a follow-up for a customer who only said goodbye', () => {
    const score = scoreOne('maybe later, thanks');

    expect(score.factors).not.toContain('awaiting_followup');
    expect(score.buyProbability).toBeLessThanOrEqual(0.15);
  });

  it('stores the evidence so a later read explains the score the same way', () => {
    const db = new Database(':memory:');
    const store = new PredictiveScoreStore(db);
    const score = scoreOne('بكام الشحن؟ عايز اطلب النهارده');
    store.upsert(score);

    expect(store.get('default', CHAT_ID)?.evidence).toEqual(score.evidence);
    expect(store.list('default')[0]?.evidence).toEqual(score.evidence);
    db.close();
  });

  it('adds the evidence column to a database written before it existed', () => {
    const db = new Database(':memory:');
    new PredictiveScoreStore(db).upsert(scoreOne('بكام؟'));
    db.run('ALTER TABLE predictive_scores DROP COLUMN evidence_json');
    db.run("DELETE FROM schema_migrations WHERE store = 'sales.predictive' AND version = 2");

    const reopened = new PredictiveScoreStore(db);
    expect(reopened.get('default', CHAT_ID)?.evidence).toEqual([]);
    reopened.upsert(scoreOne('بكام؟'));
    expect(reopened.get('default', CHAT_ID)?.evidence.map((entry) => entry.cue)).toEqual(['price_inquiry']);
    db.close();
  });

  it('skips stored evidence entries it does not recognise', () => {
    const db = new Database(':memory:');
    const store = new PredictiveScoreStore(db);
    store.upsert(scoreOne('بكام؟'));
    db.run(
      `UPDATE predictive_scores SET evidence_json = ?`,
      [JSON.stringify([{ label: 'buy', sign: 1, weight: 0.25, phrase: 'بكام', cue: 'price_inquiry', dialect: 'eg' }, { label: 'maybe', cue: 'x' }, 'text'])]
    );
    expect(store.get('default', CHAT_ID)?.evidence).toHaveLength(1);
    db.close();
  });
});
