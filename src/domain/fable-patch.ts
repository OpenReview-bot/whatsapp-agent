import { createHash, randomUUID } from 'node:crypto';
import { isPersonaPatch, isPolicyPatch } from './assistant-settings';
import { scrubCredentials } from './credential-scrubber';
import { POLICY_RULE_INTENTS } from './moderator-intents';
import { isRecord } from './sqlite-values';
import type { ModeratorPersona, PolicyConfig, PolicyRule, VoiceProfile } from './types';
import { isSalesDialect, isSalesPersonaStyle, type SalesPlaybookConfig } from '../sales/types';
import { isMetaTemplateName, META_TEMPLATE_NAME_PATTERN } from './meta-template-name';

export type FablePatchMode = 'merge' | 'replace';
export type FablePatchSection = 'persona' | 'policy' | 'learning' | 'sales';

export interface FablePatchLearning {
  enforcedRules?: string[];
  bestPractices?: string[];
}

export type FablePatchSales = Partial<Omit<SalesPlaybookConfig, 'brandId' | 'updatedAt'>>;

export interface FablePatchConfig {
  persona?: Partial<ModeratorPersona>;
  policy?: Partial<PolicyConfig>;
  learning?: FablePatchLearning;
  sales?: FablePatchSales;
}

export interface FablePatchMetadata {
  id: string;
  name: string;
  description?: string;
  author?: string;
  tags: string[];
  createdAt: string;
  appVersion?: string;
  source: 'export' | 'ai' | 'manual';
  checksum: string;
}

export interface FablePatchDocument {
  format: 'fable-patch';
  schemaVersion: 1;
  metadata: FablePatchMetadata;
  config: FablePatchConfig;
}

export interface FablePatchDiffEntry {
  path: string;
  section: FablePatchSection;
  kind: 'added' | 'changed' | 'removed';
  before: unknown;
  after: unknown;
}

export interface FablePatchSnapshot {
  id: string;
  createdAt: string;
  label: string;
  config: FablePatchConfig;
}

const MAX_LIST_ITEMS = 100;
const MAX_RULE_LEN = 2000;
const MAX_SALES_TEXT_LEN = 500;
const MAX_META_TEXT_LEN = 240;

const boundedStr = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

const finiteRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      const next = value[key];
      if (next !== undefined) out[key] = canonicalize(next);
    }
    return out;
  }
  return value;
}

/**
 * Deterministic SHA-256 checksum over canonicalized FablePatchConfig.
 */
export function computePatchChecksum(config: FablePatchConfig): string {
  const canonical = JSON.stringify(canonicalize(config));
  return createHash('sha256').update(canonical).digest('hex');
}

function scrubStrings(items: string[] | undefined): string[] | undefined {
  if (!items) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const cleaned = scrubCredentials(item.trim());
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function scrubVoiceProfiles(profiles: VoiceProfile[] | undefined): VoiceProfile[] | undefined {
  if (!profiles) return undefined;
  return profiles.map((p) => ({
    ...p,
    name: scrubCredentials(p.name.trim()),
    style: scrubCredentials(p.style.trim()),
  }));
}

/**
 * Scrubs any accidental credentials/secrets from patch config strings.
 */
export function scrubPatchConfig(config: FablePatchConfig): FablePatchConfig {
  const next: FablePatchConfig = {};

  if (config.persona) {
    const p: Partial<ModeratorPersona> = { ...config.persona };
    if (p.name !== undefined) p.name = scrubCredentials(p.name.trim());
    if (p.tone !== undefined) p.tone = scrubCredentials(p.tone.trim());
    if (p.systemPrompt !== undefined) p.systemPrompt = scrubCredentials(p.systemPrompt.trim());
    if (p.rules !== undefined) p.rules = scrubStrings(p.rules) ?? [];
    if (p.voiceProfiles !== undefined) p.voiceProfiles = scrubVoiceProfiles(p.voiceProfiles);
    next.persona = p;
  }

  if (config.policy) {
    next.policy = {
      ...config.policy,
      ...(config.policy.rules ? { rules: config.policy.rules.map((r) => ({ ...r, id: scrubCredentials(r.id.trim()), intent: scrubCredentials(r.intent.trim()) })) } : {}),
    };
  }

  if (config.learning) {
    const learning: FablePatchLearning = {};
    if (config.learning.enforcedRules !== undefined) {
      learning.enforcedRules = scrubStrings(config.learning.enforcedRules) ?? [];
    }
    if (config.learning.bestPractices !== undefined) {
      learning.bestPractices = scrubStrings(config.learning.bestPractices) ?? [];
    }
    next.learning = learning;
  }

  if (config.sales) {
    const s: FablePatchSales = { ...config.sales };
    if (s.valueProposition !== undefined) s.valueProposition = scrubCredentials(s.valueProposition.trim());
    if (s.guaranteeStatement !== undefined) s.guaranteeStatement = scrubCredentials(s.guaranteeStatement.trim());
    next.sales = s;
  }

  return next;
}

export function buildFablePatchDocument(
  config: FablePatchConfig,
  meta: Partial<Omit<FablePatchMetadata, 'checksum'>> = {},
): FablePatchDocument {
  const scrubbed = scrubPatchConfig(config);
  const checksum = computePatchChecksum(scrubbed);
  const tags = Array.isArray(meta.tags)
    ? Array.from(new Set(meta.tags.map((t) => scrubCredentials(t.trim())).filter(Boolean))).slice(0, 20)
    : [];

  return {
    format: 'fable-patch',
    schemaVersion: 1,
    metadata: {
      id: meta.id && boundedStr(meta.id, 120) ? meta.id.trim() : randomUUID(),
      name: meta.name && boundedStr(meta.name, MAX_META_TEXT_LEN) ? scrubCredentials(meta.name.trim()) : 'Fable-Patch Preset',
      ...(meta.description && meta.description.trim()
        ? { description: scrubCredentials(meta.description.trim()).slice(0, 1000) }
        : {}),
      ...(meta.author && meta.author.trim()
        ? { author: scrubCredentials(meta.author.trim()).slice(0, 120) }
        : {}),
      tags,
      createdAt: meta.createdAt && boundedStr(meta.createdAt, 64) ? meta.createdAt.trim() : new Date().toISOString(),
      ...(meta.appVersion ? { appVersion: meta.appVersion } : {}),
      source: meta.source === 'ai' || meta.source === 'manual' ? meta.source : 'export',
      checksum,
    },
    config: scrubbed,
  };
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every((v) => boundedStr(v, MAX_RULE_LEN));
}

function validateLearningPatch(value: unknown): string[] {
  if (!isRecord(value)) return ['config.learning must be an object'];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (k === 'enforcedRules' || k === 'bestPractices') {
      if (!isStringList(v)) {
        errors.push(`config.learning.${k} must be an array of up to ${MAX_LIST_ITEMS} non-empty strings (max ${MAX_RULE_LEN} chars)`);
      }
    } else {
      errors.push(`Unknown key in config.learning: ${k}`);
    }
  }
  return errors;
}

function validateSalesPatch(value: unknown): string[] {
  if (!isRecord(value)) return ['config.sales must be an object'];
  const errors: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    switch (k) {
      case 'enabled':
        if (typeof v !== 'boolean') errors.push('config.sales.enabled must be a boolean');
        break;
      case 'personaStyle':
        if (!isSalesPersonaStyle(v)) errors.push('config.sales.personaStyle must be consultative_closer, warm_advisor, or direct_deal_maker');
        break;
      case 'dialect':
        if (!isSalesDialect(v)) errors.push('config.sales.dialect must be ar-EG, ar-SA, or en');
        break;
      case 'maxDiscountPct':
        if (!finiteRange(v, 0, 100)) errors.push('config.sales.maxDiscountPct must be between 0 and 100');
        break;
      case 'requireApprovalAboveCents':
        if (!finiteRange(v, 0, Number.MAX_SAFE_INTEGER)) errors.push('config.sales.requireApprovalAboveCents must be >= 0');
        break;
      case 'autoFollowUpHours':
        if (!finiteRange(v, 0, 720)) errors.push('config.sales.autoFollowUpHours must be between 0 and 720');
        break;
      case 'followUpTemplate':
        if (typeof v !== 'string' || (v !== '' && !isMetaTemplateName(v))) {
          errors.push('config.sales.followUpTemplate must be a Meta template name (lowercase letters, digits, underscores)');
        }
        break;
      case 'valueProposition':
      case 'guaranteeStatement':
        if (typeof v !== 'string' || v.length > MAX_SALES_TEXT_LEN) {
          errors.push(`config.sales.${k} must be a string up to ${MAX_SALES_TEXT_LEN} chars`);
        }
        break;
      default:
        errors.push(`Unknown key in config.sales: ${k}`);
    }
  }
  return errors;
}

function isLearningPatchValue(value: unknown): value is FablePatchLearning {
  return validateLearningPatch(value).length === 0;
}

function isSalesPatchValue(value: unknown): value is FablePatchSales {
  return validateSalesPatch(value).length === 0;
}

export type ParseFablePatchResult =
  | { ok: true; patch: FablePatchDocument; warnings: string[]; checksumVerified: boolean }
  | { ok: false; errors: string[] };

/**
 * Strictly validates an untrusted Fable-Patch JSON object and scrubs credentials.
 */
export function parseFablePatchDocument(raw: unknown): ParseFablePatchResult {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['Patch payload must be a JSON object'] };
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!['format', 'schemaVersion', 'metadata', 'config'].includes(key)) {
      errors.push(`Unknown top-level field: ${key}`);
    }
  }

  if (raw.format !== 'fable-patch') {
    errors.push('format must equal "fable-patch"');
  }
  if (raw.schemaVersion !== 1) {
    errors.push('schemaVersion must equal 1');
  }
  if (!isRecord(raw.config)) {
    errors.push('config must be an object');
  }

  if (errors.length > 0 || !isRecord(raw.config)) return { ok: false, errors };

  const cfg = raw.config;
  const configKeys = Object.keys(cfg);
  for (const key of configKeys) {
    if (!['persona', 'policy', 'learning', 'sales'].includes(key)) {
      errors.push(`Unknown config section: ${key}`);
    }
  }

  if (cfg.persona === undefined && cfg.policy === undefined && cfg.learning === undefined && cfg.sales === undefined) {
    errors.push('config must include at least one section (persona, policy, learning, or sales)');
  }

  const personaPatch = cfg.persona !== undefined && isPersonaPatch(cfg.persona) ? cfg.persona : undefined;
  if (cfg.persona !== undefined && !personaPatch) {
    errors.push('config.persona contains invalid or out-of-bounds fields');
  }

  const policyPatch = cfg.policy !== undefined && isPolicyPatch(cfg.policy) ? cfg.policy : undefined;
  if (cfg.policy !== undefined && !policyPatch) {
    errors.push(`config.policy contains invalid or out-of-bounds fields (rule intents must be one of: ${POLICY_RULE_INTENTS.join(', ')})`);
  }

  let learningPatch: FablePatchLearning | undefined;
  if (cfg.learning !== undefined) {
    const lErrors = validateLearningPatch(cfg.learning);
    errors.push(...lErrors);
    if (lErrors.length === 0 && isLearningPatchValue(cfg.learning)) {
      learningPatch = cfg.learning;
    }
  }

  let salesPatch: FablePatchSales | undefined;
  if (cfg.sales !== undefined) {
    const sErrors = validateSalesPatch(cfg.sales);
    errors.push(...sErrors);
    if (sErrors.length === 0 && isSalesPatchValue(cfg.sales)) {
      salesPatch = cfg.sales;
    }
  }

  let providedMeta: Record<string, unknown> = {};
  if (raw.metadata !== undefined) {
    if (!isRecord(raw.metadata)) {
      errors.push('metadata must be an object when provided');
    } else {
      providedMeta = raw.metadata;
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const typedConfig: FablePatchConfig = {
    ...(personaPatch !== undefined ? { persona: personaPatch } : {}),
    ...(policyPatch !== undefined ? { policy: policyPatch } : {}),
    ...(learningPatch !== undefined ? { learning: learningPatch } : {}),
    ...(salesPatch !== undefined ? { sales: salesPatch } : {}),
  };

  const scrubbed = scrubPatchConfig(typedConfig);
  const expectedChecksum = computePatchChecksum(scrubbed);
  const providedChecksum = typeof providedMeta.checksum === 'string' ? providedMeta.checksum.trim() : '';

  let checksumVerified = false;
  if (!providedChecksum) {
    warnings.push('No metadata.checksum provided; computed fresh checksum on import.');
  } else if (providedChecksum !== expectedChecksum) {
    warnings.push('metadata.checksum does not match config payload (expected for manually edited or AI-generated patches).');
  } else {
    checksumVerified = true;
  }

  const rawTags = Array.isArray(providedMeta.tags)
    ? providedMeta.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).slice(0, 20)
    : [];

  const patch = buildFablePatchDocument(scrubbed, {
    id: typeof providedMeta.id === 'string' ? providedMeta.id : undefined,
    name: typeof providedMeta.name === 'string' ? providedMeta.name : 'Imported Fable-Patch',
    description: typeof providedMeta.description === 'string' ? providedMeta.description : undefined,
    author: typeof providedMeta.author === 'string' ? providedMeta.author : undefined,
    tags: rawTags,
    createdAt: typeof providedMeta.createdAt === 'string' ? providedMeta.createdAt : undefined,
    appVersion: typeof providedMeta.appVersion === 'string' ? providedMeta.appVersion : undefined,
    source: providedMeta.source === 'ai' || providedMeta.source === 'manual' ? providedMeta.source : 'export',
  });

  return { ok: true, patch, warnings, checksumVerified };
}

function mergeById<T extends { id: string }>(current: T[] = [], incoming: T[] = []): T[] {
  const byId = new Map<string, T>();
  for (const item of current) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return Array.from(byId.values());
}

function mergeUniqueStrings(current: string[] = [], incoming: string[] = []): string[] {
  return Array.from(new Set([...current, ...incoming])).slice(0, MAX_LIST_ITEMS);
}

function equalJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function diffFlatObject(
  section: FablePatchSection,
  beforeObj: object,
  afterObj: object,
  diff: FablePatchDiffEntry[],
): void {
  const beforeEntries = new Map<string, unknown>(Object.entries(beforeObj));
  const afterEntries = new Map<string, unknown>(Object.entries(afterObj));
  const keys = Array.from(new Set([...beforeEntries.keys(), ...afterEntries.keys()])).toSorted();
  for (const key of keys) {
    const before = beforeEntries.get(key);
    const after = afterEntries.get(key);
    if (before === undefined && after === undefined) continue;
    if (before === undefined) {
      diff.push({ path: `${section}.${key}`, section, kind: 'added', before: null, after });
    } else if (after === undefined) {
      diff.push({ path: `${section}.${key}`, section, kind: 'removed', before, after: null });
    } else if (!equalJson(before, after)) {
      diff.push({ path: `${section}.${key}`, section, kind: 'changed', before, after });
    }
  }
}

/**
 * Computes the effective merged/replaced config and field-level diff without mutating stores.
 */
export function computeEffectivePatchConfig(
  current: FablePatchConfig,
  incoming: FablePatchConfig,
  mode: FablePatchMode,
): { effective: FablePatchConfig; diff: FablePatchDiffEntry[]; warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  const effective: FablePatchConfig = {};

  if (incoming.persona) {
    const curPersona = current.persona ?? {};
    if (mode === 'replace') {
      effective.persona = { ...curPersona, ...incoming.persona };
    } else {
      const mergedPersona: Partial<ModeratorPersona> = { ...curPersona, ...incoming.persona };
      if (incoming.persona.rules !== undefined) {
        mergedPersona.rules = mergeUniqueStrings(curPersona.rules, incoming.persona.rules);
      }
      if (incoming.persona.voiceProfiles !== undefined) {
        const mergedVoices = mergeById<VoiceProfile>(curPersona.voiceProfiles, incoming.persona.voiceProfiles);
        if (mergedVoices.length > 20) {
          warnings.push('Merged voiceProfiles exceeded 20 entries; truncated to latest 20.');
        }
        mergedPersona.voiceProfiles = mergedVoices.slice(0, 20);
      }
      effective.persona = mergedPersona;
    }

    const minDelay = effective.persona.minTypingDelayMs ?? 0;
    const maxDelay = effective.persona.maxTypingDelayMs ?? 0;
    if (minDelay > maxDelay) {
      errors.push(`persona.minTypingDelayMs (${minDelay}) cannot exceed persona.maxTypingDelayMs (${maxDelay})`);
    }
  }

  if (incoming.policy) {
    const curPolicy = current.policy ?? {};
    if (mode === 'replace') {
      effective.policy = { ...curPolicy, ...incoming.policy };
    } else {
      const mergedPolicy: Partial<PolicyConfig> = { ...curPolicy, ...incoming.policy };
      if (incoming.policy.rules !== undefined) {
        const mergedRules = mergeById<PolicyRule>(curPolicy.rules, incoming.policy.rules);
        if (mergedRules.length > MAX_LIST_ITEMS) {
          warnings.push(`Merged policy.rules exceeded ${MAX_LIST_ITEMS}; truncated.`);
        }
        mergedPolicy.rules = mergedRules.slice(0, MAX_LIST_ITEMS);
      }
      effective.policy = mergedPolicy;
    }
  }

  if (incoming.learning) {
    const curLearning = current.learning ?? {};
    if (mode === 'replace') {
      effective.learning = {
        ...(incoming.learning.enforcedRules !== undefined
          ? { enforcedRules: incoming.learning.enforcedRules }
          : curLearning.enforcedRules !== undefined
            ? { enforcedRules: [...curLearning.enforcedRules] }
            : {}),
        ...(incoming.learning.bestPractices !== undefined
          ? { bestPractices: incoming.learning.bestPractices }
          : curLearning.bestPractices !== undefined
            ? { bestPractices: [...curLearning.bestPractices] }
            : {}),
      };
    } else {
      effective.learning = {
        enforcedRules: incoming.learning.enforcedRules !== undefined
          ? mergeUniqueStrings(curLearning.enforcedRules, incoming.learning.enforcedRules)
          : [...(curLearning.enforcedRules ?? [])],
        bestPractices: incoming.learning.bestPractices !== undefined
          ? mergeUniqueStrings(curLearning.bestPractices, incoming.learning.bestPractices)
          : [...(curLearning.bestPractices ?? [])],
      };
    }
  }

  if (incoming.sales) {
    const curSales = current.sales ?? {};
    effective.sales = { ...curSales, ...incoming.sales };
    if (
      typeof effective.sales.maxDiscountPct === 'number' &&
      effective.sales.maxDiscountPct > 50
    ) {
      warnings.push('sales.maxDiscountPct > 50 will be clamped to 50 by SalesPipelineStore.');
    }
  }

  const diff: FablePatchDiffEntry[] = [];
  if (effective.persona) {
    diffFlatObject('persona', current.persona ?? {}, effective.persona, diff);
  }
  if (effective.policy) {
    diffFlatObject('policy', current.policy ?? {}, effective.policy, diff);
  }
  if (effective.learning) {
    diffFlatObject('learning', current.learning ?? {}, effective.learning, diff);
  }
  if (effective.sales) {
    diffFlatObject('sales', current.sales ?? {}, effective.sales, diff);
  }

  return { effective, diff, warnings, errors };
}

export function getFablePatchJsonSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'FablePatchDocument',
    type: 'object',
    additionalProperties: false,
    required: ['format', 'schemaVersion', 'config'],
    properties: {
      format: { const: 'fable-patch' },
      schemaVersion: { const: 1 },
      metadata: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string', maxLength: 240 },
          description: { type: 'string', maxLength: 1000 },
          author: { type: 'string', maxLength: 120 },
          tags: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          createdAt: { type: 'string' },
          source: { enum: ['export', 'ai', 'manual'] },
          checksum: { type: 'string' },
        },
      },
      config: {
        type: 'object',
        additionalProperties: false,
        properties: {
          persona: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', maxLength: 120 },
              language: { type: 'string', maxLength: 120 },
              tone: { type: 'string', maxLength: 2000 },
              systemPrompt: { type: 'string', maxLength: 30000 },
              rules: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 100 },
              model: { type: 'string', maxLength: 160 },
              voiceName: { type: 'string', maxLength: 160 },
              voiceReplyMode: { enum: ['when_asked', 'mirror'] },
              temperature: { type: 'number', minimum: 0, maximum: 2 },
              minConfidence: { type: 'number', minimum: 0, maximum: 1 },
              simulateTypingDelay: { type: 'boolean' },
              minTypingDelayMs: { type: 'integer', minimum: 0, maximum: 60000 },
              maxTypingDelayMs: { type: 'integer', minimum: 0, maximum: 60000 },
              replyDelayMinSeconds: { type: 'integer', minimum: 0, maximum: 600 },
              replyDelayMaxSeconds: { type: 'integer', minimum: 0, maximum: 600 },
              presenceAwareTurnTaking: { type: 'boolean' },
              presenceMode: { enum: ['always_online', 'online_when_replying'] },
              reactions: { enum: ['on', 'off'] },
              acknowledgements: { enum: ['off', 'reaction_preferred', 'short_text_preferred'] },
              constitution: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 7 },
            },
          },
          policy: {
            type: 'object',
            additionalProperties: false,
            properties: {
              version: { type: 'integer', minimum: 1 },
              defaultAction: { enum: ['reply', 'draft', 'ignore', 'human', 'act'] },
              minConfidence: { type: 'number', minimum: 0, maximum: 1 },
              rules: {
                type: 'array',
                maxItems: 100,
                items: {
                  type: 'object',
                  required: ['id', 'intent', 'effect'],
                  properties: {
                    id: { type: 'string', maxLength: 120 },
                    intent: { enum: POLICY_RULE_INTENTS },
                    effect: { enum: ['allow', 'require_approval', 'deny'] },
                    action: { enum: ['reply', 'draft', 'ignore', 'human', 'act'] },
                    minConfidence: { type: 'number', minimum: 0, maximum: 1 },
                  },
                },
              },
            },
          },
          learning: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enforcedRules: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 100 },
              bestPractices: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 100 },
            },
          },
          sales: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabled: { type: 'boolean' },
              personaStyle: { enum: ['consultative_closer', 'warm_advisor', 'direct_deal_maker'] },
              dialect: { enum: ['ar-EG', 'ar-SA', 'en'] },
              maxDiscountPct: { type: 'number', minimum: 0, maximum: 50 },
              requireApprovalAboveCents: { type: 'number', minimum: 0 },
              autoFollowUpHours: { type: 'number', minimum: 1, maximum: 168 },
              followUpTemplate: { type: 'string', pattern: `^(?:${META_TEMPLATE_NAME_PATTERN})?$` },
              valueProposition: { type: 'string', maxLength: 500 },
              guaranteeStatement: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
    },
  };
}

export function buildExternalAiPromptTemplate(): string {
  return [
    'Generate a valid Fable-Patch v1 JSON configuration file for our WhatsApp AI Assistant.',
    'Rules:',
    '1. Return ONLY raw valid JSON (no markdown fences, no commentary).',
    '2. Never include real API keys, passwords, tokens, phone numbers, or customer PII.',
    '3. Keep "format": "fable-patch" and "schemaVersion": 1.',
    '4. Only include keys matching this JSON Schema:',
    JSON.stringify(getFablePatchJsonSchema(), null, 2),
    '',
    'Describe the assistant you want below:',
    '<YOUR_REQUIREMENTS_HERE>',
  ].join('\n');
}
