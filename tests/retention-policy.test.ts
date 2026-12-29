import { describe, expect, it } from 'bun:test';
import {
  RETENTION_TABLES,
  resolveRetentionPolicy,
  retentionCutoffs,
} from '../src/persistence/retention-policy';

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe('retention policy defaults (#452)', () => {
  it('ships the issue defaults per table', () => {
    const policy = resolveRetentionPolicy({});
    expect(policy.enabled).toBe(true);
    expect(policy.batchSize).toBe(500);
    expect(policy.intervalMs).toBe(6 * HOUR);
    expect(policy.warnings).toEqual([]);

    const jobs = policy.tables.inbound_jobs;
    expect(jobs.emptyAfterMs).toBe(7 * DAY);
    expect(jobs.emptyFailedAfterMs).toBe(30 * DAY);
    expect(jobs.deleteAfterMs).toBe(90 * DAY);
    expect(jobs.floorMs).toBe(30 * DAY);

    expect(policy.tables.inbound_job_events.deleteAfterMs).toBe(180 * DAY);
    expect(policy.tables.inbound_job_events.emptyAfterMs).toBeUndefined();
    expect(policy.tables.send_intent_events.deleteAfterMs).toBe(180 * DAY);
    expect(policy.tables.send_attempts.deleteAfterMs).toBe(90 * DAY);
    expect(policy.tables.send_intents.emptyAfterMs).toBe(30 * DAY);
    expect(policy.tables.send_intents.deleteAfterMs).toBe(365 * DAY);

    const deliveries = policy.tables.crm_webhook_deliveries;
    expect(deliveries.emptyAfterMs).toBe(30 * DAY);
    expect(deliveries.deleteAfterMs).toBe(90 * DAY);
    expect(deliveries.floorMs).toBe(30 * DAY);

    const archive = policy.tables.webhook_archive;
    expect(archive.emptyAfterMs).toBe(30 * DAY);
    expect(archive.emptyFailedAfterMs).toBe(90 * DAY);
    expect(archive.deleteAfterMs).toBe(180 * DAY);

    const receipts = policy.tables.idempotency_receipts;
    expect(receipts.deleteAfterMs).toBe(24 * HOUR);
    expect(receipts.floorMs).toBe(1 * HOUR);

    const audit = policy.tables.settings_audit_log;
    expect(audit.deleteAfterMs).toBe(180 * DAY);
    expect(audit.floorMs).toBe(30 * DAY);
  });

  it('covers exactly the operational ledgers and never suppression or contact tables', () => {
    expect([...RETENTION_TABLES].toSorted()).toEqual([
      'crm_webhook_deliveries',
      'idempotency_receipts',
      'inbound_job_events',
      'inbound_jobs',
      'send_attempts',
      'send_intent_events',
      'send_intents',
      'settings_audit_log',
      'webhook_archive',
    ]);
    const policy = resolveRetentionPolicy({});
    for (const table of RETENTION_TABLES) {
      expect(policy.tables[table].rationale.length).toBeGreaterThan(20);
    }
  });

  it('derives cutoffs from the resolved policy', () => {
    const policy = resolveRetentionPolicy({});
    const now = 1_800_000_000_000;
    const cutoffs = retentionCutoffs(policy.tables.inbound_jobs, now);
    expect(cutoffs.emptyBefore).toBe(now - 7 * DAY);
    expect(cutoffs.emptyFailedBefore).toBe(now - 30 * DAY);
    expect(cutoffs.deleteBefore).toBe(now - 90 * DAY);
  });
});

describe('retention policy env parsing (#452)', () => {
  it('clamps a delete window below the floor up to the floor and warns', () => {
    const policy = resolveRetentionPolicy({ WA_RETENTION_INBOUND_JOBS_DELETE_DAYS: '1' });
    expect(policy.tables.inbound_jobs.deleteAfterMs).toBe(30 * DAY);
    expect(policy.warnings.some((w) => w.includes('WA_RETENTION_INBOUND_JOBS_DELETE_DAYS'))).toBe(true);
  });

  it('clamps a delete window above the ceiling down to the ceiling and warns', () => {
    const policy = resolveRetentionPolicy({ WA_RETENTION_INBOUND_JOBS_DELETE_DAYS: '5000' });
    expect(policy.tables.inbound_jobs.deleteAfterMs).toBe(policy.tables.inbound_jobs.ceilingMs);
    expect(policy.tables.inbound_jobs.ceilingMs).toBe(730 * DAY);
    expect(policy.warnings.length).toBeGreaterThan(0);
  });

  it('resolves garbage env to the default instead of throwing at boot', () => {
    for (const garbage of ['abc', '-5', '0', 'NaN', '1e999', ' ']) {
      const policy = resolveRetentionPolicy({ WA_RETENTION_SEND_ATTEMPTS_DELETE_DAYS: garbage });
      expect(policy.tables.send_attempts.deleteAfterMs).toBe(90 * DAY);
      expect(policy.warnings.some((w) => w.includes('WA_RETENTION_SEND_ATTEMPTS_DELETE_DAYS'))).toBe(true);
    }
  });

  it('clamps empty-after to delete-after so the two-step order can never invert', () => {
    const policy = resolveRetentionPolicy({
      WA_RETENTION_INBOUND_JOBS_EMPTY_DAYS: '200',
      WA_RETENTION_INBOUND_JOBS_DELETE_DAYS: '90',
    });
    expect(policy.tables.inbound_jobs.emptyAfterMs).toBe(90 * DAY);
    expect(policy.warnings.some((w) => w.includes('WA_RETENTION_INBOUND_JOBS_EMPTY_DAYS'))).toBe(true);
  });

  it('keeps failed-job media longer than completed-job media', () => {
    const policy = resolveRetentionPolicy({ WA_RETENTION_INBOUND_JOBS_EMPTY_FAILED_DAYS: '2' });
    expect(policy.tables.inbound_jobs.emptyFailedAfterMs).toBeGreaterThanOrEqual(
      policy.tables.inbound_jobs.emptyAfterMs ?? 0,
    );
  });

  it('floors idempotency receipts at one hour', () => {
    const policy = resolveRetentionPolicy({ WA_RETENTION_IDEMPOTENCY_RECEIPTS_DELETE_HOURS: '0.25' });
    expect(policy.tables.idempotency_receipts.deleteAfterMs).toBe(1 * HOUR);
  });

  it('disables only on an explicit word; garbage resolves to the safe side (on, with defaults)', () => {
    expect(resolveRetentionPolicy({ WA_RETENTION_ENABLED: 'off' }).enabled).toBe(false);
    expect(resolveRetentionPolicy({ WA_RETENTION_ENABLED: 'FALSE' }).enabled).toBe(false);
    const garbage = resolveRetentionPolicy({ WA_RETENTION_ENABLED: 'maybe' });
    expect(garbage.enabled).toBe(true);
    expect(garbage.warnings.some((w) => w.includes('WA_RETENTION_ENABLED'))).toBe(true);
  });

  it('clamps batch size, run budget, and interval to sane bounds', () => {
    const policy = resolveRetentionPolicy({
      WA_RETENTION_BATCH_SIZE: '999999',
      WA_RETENTION_RUN_BUDGET: '5',
      WA_RETENTION_INTERVAL_HOURS: '0.01',
    });
    expect(policy.batchSize).toBe(5_000);
    expect(policy.runBudgetRows).toBe(100);
    expect(policy.intervalMs).toBe(1 * HOUR);
  });

  it('accepts operator overrides inside the bounds without warnings', () => {
    const policy = resolveRetentionPolicy({
      WA_RETENTION_INBOUND_JOBS_DELETE_DAYS: '120',
      WA_RETENTION_BATCH_SIZE: '250',
      WA_RETENTION_INTERVAL_HOURS: '12',
    });
    expect(policy.tables.inbound_jobs.deleteAfterMs).toBe(120 * DAY);
    expect(policy.batchSize).toBe(250);
    expect(policy.intervalMs).toBe(12 * HOUR);
    expect(policy.warnings).toEqual([]);
  });
});
