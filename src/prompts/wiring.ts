/**
 * #459 (wiring half): connects the immutable version store to the live paths.
 * The moderator resolves its prompt through here once per turn, persona and sales
 * edits become drafts here, and a pointed version whose hash no longer verifies
 * falls back to the last known-good version instead of reaching a customer.
 */
import type { PromptStamp } from '../domain/types';
import { logEvent } from '../observability/safe-log';
import { composePrompt, type ComposedPrompt } from './compose';
import {
  PROMPT_LAYERS,
  verifyVersionHash,
  type PromptLayer,
  type PromptVersion,
  type PromptVersionStore,
} from './prompt-versions';

export interface PersonaPromptText {
  systemPrompt: string;
  rules: string[];
}

const RULES_MARKER = '<<<persona-rules>>>';

/**
 * The tenant layer's bytes: the owner's system prompt, then the rules. One fixed
 * serialization, so the same persona always produces the same version content and
 * a draft diff shows exactly the words that changed.
 */
export function serializePersonaPrompt(persona: PersonaPromptText): string {
  const rules = persona.rules.map((rule) => `- ${rule}`).join('\n');
  return `${persona.systemPrompt.trim()}\n\n${RULES_MARKER}\n${rules}`;
}

export function parsePersonaPrompt(content: string): PersonaPromptText {
  const markerAt = content.indexOf(`\n${RULES_MARKER}`);
  if (markerAt < 0) return { systemPrompt: content.trim(), rules: [] };
  const systemPrompt = content.slice(0, markerAt).trim();
  const rules: string[] = [];
  for (const line of content.slice(markerAt + RULES_MARKER.length + 1).split('\n')) {
    if (line.startsWith('- ')) rules.push(line.slice(2));
    else if (line.trim() && rules.length > 0) rules[rules.length - 1] += `\n${line}`;
  }
  return { systemPrompt, rules };
}

export interface SalesPromptText {
  personaStyle: string;
  dialect: string;
  valueProposition: string;
  guaranteeStatement: string;
}

/** The campaign layer's bytes: the sales text the model reads, in fixed field order. */
export function serializeSalesPrompt(sales: SalesPromptText): string {
  return [
    `personaStyle: ${sales.personaStyle}`,
    `dialect: ${sales.dialect}`,
    `valueProposition: ${sales.valueProposition}`,
    `guaranteeStatement: ${sales.guaranteeStatement}`,
  ].join('\n');
}

export function parseSalesPrompt(content: string): SalesPromptText {
  const fields: Record<string, string> = {};
  let current = '';
  for (const line of content.split('\n')) {
    const match = /^(personaStyle|dialect|valueProposition|guaranteeStatement): (.*)$/.exec(line);
    if (match) {
      current = match[1] ?? '';
      fields[current] = match[2] ?? '';
    } else if (current) {
      fields[current] = `${fields[current] ?? ''}\n${line}`;
    }
  }
  return {
    personaStyle: fields.personaStyle ?? '',
    dialect: fields.dialect ?? '',
    valueProposition: (fields.valueProposition ?? '').trim(),
    guaranteeStatement: (fields.guaranteeStatement ?? '').trim(),
  };
}

export interface PromptMigrationResult {
  /** Layers this run seeded; empty when every layer already had versions. */
  created: PromptLayer[];
}

/**
 * Current settings become published version 1 per layer. Idempotent by construction:
 * a layer with any version is left alone, so re-running after a partial boot or a
 * restore never rewrites history or re-publishes over an owner's newer draft.
 */
export function migratePromptVersions(
  store: PromptVersionStore,
  input: {
    scopeId: string;
    platformText: string;
    persona: PersonaPromptText;
    sales?: SalesPromptText;
    now?: number;
  },
): PromptMigrationResult {
  const created: PromptLayer[] = [];
  const seed = (layer: PromptLayer, content: string): void => {
    if (store.listVersions(input.scopeId, layer).length > 0) return;
    const version = store.createVersion({
      scopeId: input.scopeId, layer, content,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    store.movePointer({
      scopeId: input.scopeId, layer, versionId: version.id,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    created.push(layer);
  };
  seed('platform', input.platformText);
  seed('tenant', serializePersonaPrompt(input.persona));
  if (input.sales) seed('campaign', serializeSalesPrompt(input.sales));
  return { created };
}

export interface TurnPrompt {
  composed: ComposedPrompt;
  stamp: PromptStamp;
  /** Platform text for this turn: the published platform layer, or the code constant when unpublished. */
  platformText: string;
  tenant?: PersonaPromptText;
  campaign?: SalesPromptText;
  /** Layers that fell back to last known-good because the pointed version failed verification. */
  degraded: PromptLayer[];
}

/** Last verified version per store+scope+layer, so a tampered pointer degrades to what last ran clean. */
const lastKnownGood = new WeakMap<PromptVersionStore, Map<string, PromptVersion>>();

function rememberGood(store: PromptVersionStore, version: PromptVersion): void {
  let byKey = lastKnownGood.get(store);
  if (!byKey) {
    byKey = new Map();
    lastKnownGood.set(store, byKey);
  }
  byKey.set(`${version.scopeId}\n${version.layer}`, version);
}

function fallbackVersion(
  store: PromptVersionStore,
  scopeId: string,
  layer: PromptLayer,
  pointed: PromptVersion,
): PromptVersion | undefined {
  const remembered = lastKnownGood.get(store)?.get(`${scopeId}\n${layer}`);
  if (remembered && remembered.id !== pointed.id && verifyVersionHash(remembered)) return remembered;
  const published = store.listVersions(scopeId, layer)
    .filter((version) => version.publishedAt !== undefined && version.id !== pointed.id && verifyVersionHash(version));
  return published[published.length - 1];
}

/**
 * Resolves the prompt a turn runs under. Called once at turn start; the returned
 * stamp is what the turn's drafts and ledger entries carry, so a publish mid-turn
 * changes the next turn, never the one already running.
 */
export function resolveTurnPrompt(
  store: PromptVersionStore,
  scopeId: string,
  input: { platformText: string },
): TurnPrompt {
  const versions = new Map<PromptLayer, PromptVersion>();
  const degraded: PromptLayer[] = [];
  for (const layer of PROMPT_LAYERS) {
    const pointed = store.pointedVersion(scopeId, layer);
    if (!pointed) continue;
    if (verifyVersionHash(pointed)) {
      rememberGood(store, pointed);
      versions.set(layer, pointed);
      continue;
    }
    logEvent('error', 'prompt_version_hash_mismatch', { scopeId, layer, version: pointed.version });
    const fallback = fallbackVersion(store, scopeId, layer, pointed);
    degraded.push(layer);
    if (fallback) versions.set(layer, fallback);
  }
  const composed = composePrompt(versions);
  const tenantVersion = versions.get('tenant');
  const campaignVersion = versions.get('campaign');
  const platformVersion = versions.get('platform');
  return {
    composed,
    stamp: {
      hash: composed.hash,
      layers: composed.layers,
      ...(degraded.length > 0 ? { degraded } : {}),
    },
    platformText: platformVersion ? platformVersion.content : input.platformText,
    ...(tenantVersion ? { tenant: parsePersonaPrompt(tenantVersion.content) } : {}),
    ...(campaignVersion ? { campaign: parseSalesPrompt(campaignVersion.content) } : {}),
    degraded,
  };
}

export interface VersionDiff {
  added: string[];
  removed: string[];
}

/** Line diff between two version contents: what publish would add and remove. */
export function diffVersionContents(from: string, to: string): VersionDiff {
  const fromLines = from.split('\n');
  const toLines = to.split('\n');
  const fromSet = new Map<string, number>();
  for (const line of fromLines) fromSet.set(line, (fromSet.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of toLines) {
    const remaining = fromSet.get(line) ?? 0;
    if (remaining > 0) fromSet.set(line, remaining - 1);
    else added.push(line);
  }
  const toSet = new Map<string, number>();
  for (const line of toLines) toSet.set(line, (toSet.get(line) ?? 0) + 1);
  const removed: string[] = [];
  for (const line of fromLines) {
    const remaining = toSet.get(line) ?? 0;
    if (remaining > 0) toSet.set(line, remaining - 1);
    else removed.push(line);
  }
  return { added, removed };
}
