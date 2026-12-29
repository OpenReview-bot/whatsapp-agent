import type { ConversationSlaSettings, SlaFlags } from './types';
import { ApiError } from './http';

const BASE_URL = '/api';

export interface SlaSettingsResponse {
  settings: ConversationSlaSettings;
  flags: SlaFlags;
}

export interface SlaSweepResult {
  success: boolean;
  summary: {
    evaluated: number;
    breached: number;
    escalated: number;
    expired: number;
    notified: number;
    autoResumed: number;
  };
}

export const slaApi = {
  async getSlaSettings(): Promise<SlaSettingsResponse> {
    const res = await fetch(`${BASE_URL}/sla/settings`);
    if (!res.ok) throw new ApiError('Failed to fetch SLA settings', res.status);
    return res.json();
  },

  async updateSlaSettings(patch: Partial<ConversationSlaSettings>): Promise<{ success: boolean; settings: ConversationSlaSettings }> {
    const res = await fetch(`${BASE_URL}/sla/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const message = body && typeof body.error === 'string' ? body.error : 'Failed to update SLA settings';
      throw new ApiError(message, res.status);
    }
    return res.json();
  },

  async runSlaSweep(): Promise<SlaSweepResult> {
    const res = await fetch(`${BASE_URL}/sla/sweep`, { method: 'POST' });
    if (!res.ok) throw new ApiError('Failed to run SLA sweep', res.status);
    return res.json();
  },
};
