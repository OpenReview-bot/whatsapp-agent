/**
 * Control-plane rows behind the merchant cockpit (docs/salla/04 §2, §3): single-use launch links
 * and the settings a merchant keeps in the cockpit.
 *
 * A launch link is stored only as its SHA-256, so a copy of the database opens no session, and it is
 * spent by a guarded UPDATE, so two clicks on the same link open at most one session.
 */
import type { Database } from 'bun:sqlite';
import { isRecord } from '../../mcp/records';
import { DIALECTS, REPLY_MODES, type SallaDialect, type SallaReplyMode } from './schema';

export const MAX_POLICY_LENGTH = 2_000;

export interface SallaMerchantProfile {
  replyMode: SallaReplyMode;
  dialect: SallaDialect;
  voiceReplies: boolean;
  policies: { returns: string; shipping: string; branches: string };
  lastManualSyncMs: number | null;
}

export interface SallaTemplateState {
  name: string;
  status: string;
}

export const DEFAULT_MERCHANT_PROFILE: SallaMerchantProfile = {
  replyMode: 'copilot', dialect: 'saudi', voiceReplies: false,
  policies: { returns: '', shipping: '', branches: '' }, lastManualSyncMs: null,
};

interface ProfileRow {
  reply_mode: string; dialect: string; voice_replies: number;
  policy_returns: string; policy_shipping: string; policy_branches: string; last_manual_sync_ms: number | null;
}

const replyModeOf = (value: string): SallaReplyMode => REPLY_MODES.find((mode) => mode === value) ?? 'copilot';
const dialectOf = (value: string): SallaDialect => DIALECTS.find((dialect) => dialect === value) ?? 'saudi';

function policyText(value: string): string {
  const text = value.replace(/\r\n/g, '\n').trim();
  // Control characters other than new lines and tabs never reach the assistant's knowledge.
  const control = /\p{Cc}/u.test(text.replace(/[\n\t]/g, ''));
  if (text.length > MAX_POLICY_LENGTH || control) throw new Error('Invalid store policy text');
  return text;
}

export class SallaMerchantStore {
  constructor(private readonly db: Database) {}

  /** Saves a launch link's hash; the link opens a session once, before `expiresAtMs`. */
  saveLaunchToken(tokenHash: string, merchantId: string, expiresAtMs: number, now: number): void {
    this.db.query('INSERT INTO salla_launch_tokens (token_hash, merchant_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(tokenHash, merchantId, expiresAtMs, now);
    // Spent and expired links are dropped as new ones are made, so the table stays small.
    this.db.query('DELETE FROM salla_launch_tokens WHERE expires_at_ms < ?').run(now - 86_400_000);
  }

  /** Spends a launch link. Returns its merchant, or undefined when the link is unknown, spent or expired. */
  consumeLaunchToken(tokenHash: string, now: number): string | undefined {
    const row = this.db.query<{ merchant_id: string }, [number, string, number]>(`UPDATE salla_launch_tokens SET used_at_ms = ?
      WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ? RETURNING merchant_id`).get(now, tokenHash, now);
    return row?.merchant_id;
  }

  profile(merchantId: string): SallaMerchantProfile {
    const row = this.db.query<ProfileRow, [string]>(`SELECT reply_mode, dialect, voice_replies, policy_returns, policy_shipping,
      policy_branches, last_manual_sync_ms FROM salla_merchant_profiles WHERE merchant_id = ?`).get(merchantId);
    if (!row) return structuredClone(DEFAULT_MERCHANT_PROFILE);
    return {
      replyMode: replyModeOf(row.reply_mode), dialect: dialectOf(row.dialect), voiceReplies: row.voice_replies === 1,
      policies: { returns: row.policy_returns, shipping: row.policy_shipping, branches: row.policy_branches },
      lastManualSyncMs: row.last_manual_sync_ms,
    };
  }

  saveProfile(merchantId: string, change: Partial<Omit<SallaMerchantProfile, 'lastManualSyncMs'>>, now: number): SallaMerchantProfile {
    const current = this.profile(merchantId);
    const next: SallaMerchantProfile = {
      ...current, ...change,
      policies: {
        returns: policyText(change.policies?.returns ?? current.policies.returns),
        shipping: policyText(change.policies?.shipping ?? current.policies.shipping),
        branches: policyText(change.policies?.branches ?? current.policies.branches),
      },
    };
    this.ensureRow(merchantId, now);
    this.db.query(`UPDATE salla_merchant_profiles SET reply_mode = ?, dialect = ?, voice_replies = ?, policy_returns = ?,
      policy_shipping = ?, policy_branches = ?, updated_at_ms = ? WHERE merchant_id = ?`).run(next.replyMode, next.dialect,
      next.voiceReplies ? 1 : 0, next.policies.returns, next.policies.shipping, next.policies.branches, now, merchantId);
    return next;
  }

  /**
   * Claims a manual catalog refresh. Returns true and stamps the time when the last one is at least
   * `cooldownMs` old; false while the cooldown runs, so two quick clicks queue one pull.
   */
  claimManualSync(merchantId: string, cooldownMs: number, now: number): boolean {
    this.ensureRow(merchantId, now);
    return this.db.query(`UPDATE salla_merchant_profiles SET last_manual_sync_ms = ?, updated_at_ms = ?
      WHERE merchant_id = ? AND (last_manual_sync_ms IS NULL OR last_manual_sync_ms <= ?)`).run(now, now, merchantId, now - cooldownMs).changes === 1;
  }

  templates(merchantId: string): SallaTemplateState[] {
    const row = this.db.query<{ templates_json: string }, [string]>('SELECT templates_json FROM salla_merchant_profiles WHERE merchant_id = ?').get(merchantId);
    const parsed: unknown = JSON.parse(row?.templates_json ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: unknown) => {
      if (!isRecord(entry)) return [];
      const { name, status } = entry;
      return typeof name === 'string' && typeof status === 'string' ? [{ name, status }] : [];
    });
  }

  saveTemplates(merchantId: string, templates: readonly SallaTemplateState[], now: number): void {
    this.ensureRow(merchantId, now);
    this.db.query('UPDATE salla_merchant_profiles SET templates_json = ?, updated_at_ms = ? WHERE merchant_id = ?')
      .run(JSON.stringify(templates.map(({ name, status }) => ({ name, status }))), now, merchantId);
  }

  private ensureRow(merchantId: string, now: number): void {
    this.db.query('INSERT OR IGNORE INTO salla_merchant_profiles (merchant_id, updated_at_ms) VALUES (?, ?)').run(merchantId, now);
  }
}
