import { CONVERSION_EVENTS, DEFAULT_STAGE_EVENTS } from './conversions';
import { PLATFORM_WINDOW_MAXIMA, type AttributionWindows } from './sender-config';

/**
 * #463: the owner's attribution rules, editable without a redeploy. The
 * settings layer can only ever tighten what the code already guarantees:
 * windows clamp to the platforms' maxima, stage rules may name only events
 * this app will send, and consent suppression is not a setting at all — an
 * opted-out contact is never reported, whatever the owner configures here.
 * What the owner does control is the mapping, the windows inside the maxima,
 * whether each platform's sender runs, and whether the agent may see where
 * a conversation came from (off unless the owner turns it on per brand;
 * #557 kept advertising fields out of prompts, so this stays an explicit
 * opt-in rather than a default).
 */
export interface AttributionSettings {
  /** Sales stage → conversion event. A stage absent here sends nothing. */
  stageEvents: Record<string, string>;
  /** Click/send windows in days, clamped to the platform maxima on save. */
  windowsDays: { metaClick: number; metaSend: number; googleClick: number; googleSend: number };
  /** Per-platform sender enablement. A disabled sender's conversions wait. */
  sendersEnabled: { meta: boolean; google: boolean };
  /** Whether moderator context may carry platform + campaign origin. */
  agentOriginEnabled: boolean;
}

export type AttributionSettingsPatch = Partial<AttributionSettings>;

export const DEFAULT_ATTRIBUTION_SETTINGS: AttributionSettings = {
  stageEvents: { ...DEFAULT_STAGE_EVENTS },
  windowsDays: { metaClick: 7, metaSend: 7, googleClick: 90, googleSend: 90 },
  sendersEnabled: { meta: true, google: true },
  agentOriginEnabled: false,
};

const DAY_MS = 86_400_000;
const MAX_STAGE_RULES = 32;
const MAX_STAGE_LENGTH = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampDays(value: number, maximumMs: number): number {
  return Math.min(value, maximumMs / DAY_MS);
}

/**
 * Validates an owner's settings patch. Unknown events, malformed windows and
 * non-boolean toggles are refused whole — a half-applied rules change would
 * report conversions under rules nobody chose. An empty event string unmaps
 * its stage.
 */
export function parseAttributionSettingsPatch(
  raw: unknown
): { patch: AttributionSettingsPatch } | { error: string } {
  if (!isRecord(raw)) return { error: 'settings payload must be an object' };
  const patch: AttributionSettingsPatch = {};

  if (raw.stageEvents !== undefined) {
    if (!isRecord(raw.stageEvents)) return { error: 'stageEvents must map stages to events' };
    const entries = Object.entries(raw.stageEvents);
    if (entries.length > MAX_STAGE_RULES) return { error: `stageEvents is limited to ${MAX_STAGE_RULES} stages` };
    const stageEvents: Record<string, string> = {};
    for (const [stage, event] of entries) {
      if (!stage || stage.length > MAX_STAGE_LENGTH) return { error: 'stage names must be 1-64 characters' };
      if (typeof event !== 'string') return { error: `stageEvents.${stage} must be an event name` };
      if (event === '') continue;
      if (!CONVERSION_EVENTS.has(event)) {
        return { error: `stageEvents.${stage} names an event this app will not send: ${event}` };
      }
      stageEvents[stage] = event;
    }
    patch.stageEvents = stageEvents;
  }

  if (raw.windowsDays !== undefined) {
    if (!isRecord(raw.windowsDays)) return { error: 'windowsDays must be an object' };
    const windowsDays = { ...DEFAULT_ATTRIBUTION_SETTINGS.windowsDays };
    const maxima = {
      metaClick: PLATFORM_WINDOW_MAXIMA.meta.clickWindowMs,
      metaSend: PLATFORM_WINDOW_MAXIMA.meta.sendWindowMs,
      googleClick: PLATFORM_WINDOW_MAXIMA.google.clickWindowMs,
      googleSend: PLATFORM_WINDOW_MAXIMA.google.sendWindowMs,
    } as const;
    const windowKeys = ['metaClick', 'metaSend', 'googleClick', 'googleSend'] as const;
    for (const key of windowKeys) {
      const value = raw.windowsDays[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return { error: `windowsDays.${key} must be a positive number of days` };
      }
      windowsDays[key] = clampDays(value, maxima[key]);
    }
    patch.windowsDays = windowsDays;
  }

  if (raw.sendersEnabled !== undefined) {
    if (!isRecord(raw.sendersEnabled)) return { error: 'sendersEnabled must be an object' };
    const sendersEnabled = { ...DEFAULT_ATTRIBUTION_SETTINGS.sendersEnabled };
    for (const platform of ['meta', 'google'] as const) {
      const value = raw.sendersEnabled[platform];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') return { error: `sendersEnabled.${platform} must be a boolean` };
      sendersEnabled[platform] = value;
    }
    patch.sendersEnabled = sendersEnabled;
  }

  if (raw.agentOriginEnabled !== undefined) {
    if (typeof raw.agentOriginEnabled !== 'boolean') return { error: 'agentOriginEnabled must be a boolean' };
    patch.agentOriginEnabled = raw.agentOriginEnabled;
  }

  return { patch };
}

/** Merges a validated patch over the stored settings. */
export function mergeAttributionSettings(
  current: AttributionSettings, patch: AttributionSettingsPatch
): AttributionSettings {
  return {
    stageEvents: patch.stageEvents ?? current.stageEvents,
    windowsDays: patch.windowsDays ?? current.windowsDays,
    sendersEnabled: patch.sendersEnabled ?? current.sendersEnabled,
    agentOriginEnabled: patch.agentOriginEnabled ?? current.agentOriginEnabled,
  };
}

/** Decodes stored settings defensively: anything unreadable falls back to defaults. */
export function decodeAttributionSettings(raw: unknown): AttributionSettings {
  if (!isRecord(raw)) return structuredClone(DEFAULT_ATTRIBUTION_SETTINGS);
  const parsed = parseAttributionSettingsPatch(raw);
  if ('error' in parsed) return structuredClone(DEFAULT_ATTRIBUTION_SETTINGS);
  return mergeAttributionSettings(structuredClone(DEFAULT_ATTRIBUTION_SETTINGS), parsed.patch);
}

/**
 * The windows a sync/flush actually judges by: the tightest of the owner's
 * settings, the environment windows and the platform maxima, so no layer can
 * stretch a window past what a platform accepts.
 */
function tightestWindow(days: number, envMs: number, maximumMs: number): number {
  return Math.min(days * DAY_MS, envMs, maximumMs);
}

export function effectiveWindows(settings: AttributionSettings, envWindows: AttributionWindows): AttributionWindows {
  const tightest = tightestWindow;
  return {
    meta: {
      clickWindowMs: tightest(settings.windowsDays.metaClick, envWindows.meta.clickWindowMs, PLATFORM_WINDOW_MAXIMA.meta.clickWindowMs),
      sendWindowMs: tightest(settings.windowsDays.metaSend, envWindows.meta.sendWindowMs, PLATFORM_WINDOW_MAXIMA.meta.sendWindowMs),
    },
    google: {
      clickWindowMs: tightest(settings.windowsDays.googleClick, envWindows.google.clickWindowMs, PLATFORM_WINDOW_MAXIMA.google.clickWindowMs),
      sendWindowMs: tightest(settings.windowsDays.googleSend, envWindows.google.sendWindowMs, PLATFORM_WINDOW_MAXIMA.google.sendWindowMs),
    },
  };
}

export interface AttributionSettingsWarningContext {
  pendingByPlatform: { meta: number; google: number };
  configured: { meta: boolean; google: boolean };
}

/**
 * Exit-path warnings: what a settings change would silently do, said out
 * loud. The Lead warning preserves the never-send-Lead-on-a-ctwa-click guard
 * in the owner's view — the rule may name Lead (Google and Lead Ads origins
 * may send it), but a click-to-WhatsApp origin still refuses it at planning.
 */
export function attributionSettingsWarnings(
  settings: AttributionSettings, context: AttributionSettingsWarningContext
): string[] {
  const warnings: string[] = [];
  if (Object.values(settings.stageEvents).includes('Lead')) warnings.push('lead_on_meta_click_refused');
  for (const platform of ['meta', 'google'] as const) {
    if (!settings.sendersEnabled[platform] && context.pendingByPlatform[platform] > 0) {
      warnings.push(`${platform}_sender_disabled_with_pending`);
    }
    if (settings.sendersEnabled[platform] && !context.configured[platform]) {
      warnings.push(`${platform}_sender_not_configured`);
    }
  }
  return warnings;
}
