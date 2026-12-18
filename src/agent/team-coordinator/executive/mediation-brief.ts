/**
 * #295: the "how" of a mediation, separated from the "when".
 *
 * A one-line summary and two options let an apparent resolution hide the real disagreement. The brief
 * forces the three parts that make a proposal reviewable: what both sides already accept, the actual
 * blocker, and a workable middle option. Everything here is validated in code: a brief with no
 * concrete disagreement is not a brief, and a model that writes prose instead of the schema gets
 * nothing recorded rather than a half-filled one.
 */
import { isRecord } from '../../../domain/sqlite-values';

export type BriefConfidence = 'low' | 'medium' | 'high';

export interface MediationBrief {
  /** What both sides already accept (deadline, scope, who owns what). */
  agreements: string[];
  /** The substantive blocker, not the wording of the complaint. */
  coreDisagreement: string;
  sideA: { needs: string; constraint: string };
  /** Null until the other side has been asked. */
  sideB: { needs: string; constraint: string } | null;
  middleOption: { action: string; owner: string; by: string } | null;
  confidence: BriefConfidence;
}

const MAX_LINE = 240;
const MAX_AGREEMENTS = 4;

const line = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, MAX_LINE) : null;

function side(value: unknown): { needs: string; constraint: string } | null {
  if (!isRecord(value)) return null;
  const needs = line(value.needs);
  const constraint = line(value.constraint);
  return needs && constraint ? { needs, constraint } : null;
}

/**
 * Reads a brief out of the model's answer, or null. Strict on purpose: the core disagreement is what
 * makes the brief worth having, so its absence means there is nothing to record.
 */
export function parseMediationBrief(raw: unknown): MediationBrief | null {
  if (!isRecord(raw)) return null;
  const coreDisagreement = line(raw.coreDisagreement);
  if (!coreDisagreement) return null;
  const sideA = side(raw.sideA);
  if (!sideA) return null;
  const agreements = Array.isArray(raw.agreements)
    ? raw.agreements.map(line).filter((entry): entry is string => entry !== null).slice(0, MAX_AGREEMENTS)
    : [];
  const middleRaw = isRecord(raw.middleOption) ? raw.middleOption : null;
  const action = middleRaw ? line(middleRaw.action) : null;
  const owner = middleRaw ? line(middleRaw.owner) : null;
  const by = middleRaw ? line(middleRaw.by) : null;
  const confidence: BriefConfidence = raw.confidence === 'high' || raw.confidence === 'low' ? raw.confidence : 'medium';
  return {
    agreements,
    coreDisagreement,
    sideA,
    sideB: side(raw.sideB),
    middleOption: action && owner && by ? { action, owner, by } : null,
    confidence,
  };
}

const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();

/**
 * This slice has no verified Peer B consultation. Never present model-supplied
 * agreements or a second perspective as established by this workflow.
 */
export function prepareAdvisoryBrief(brief: MediationBrief): MediationBrief | null {
  const values = [
    brief.coreDisagreement, brief.sideA.needs, brief.sideA.constraint,
    ...(brief.middleOption ? [brief.middleOption.action, brief.middleOption.owner, brief.middleOption.by] : []),
  ].map(clean);
  if (values.some((value) => !value || /https?:\/\/|\bwww\.|[^\s]+@[^\s]+|(?:\p{Nd}[+() .-]*){7,}/iu.test(value))) return null;
  const [coreDisagreement, needs, constraint, action, owner, by] = values;
  if (!coreDisagreement || !needs || !constraint) return null;
  return {
    agreements: [], coreDisagreement, sideA: { needs, constraint }, sideB: null,
    middleOption: action && owner && by ? { action, owner, by } : null,
    confidence: 'low',
  };
}

export function renderBriefNotice(brief: MediationBrief): string {
  const parts = [
    'ملاحظات مبدئية للمراجعة وليست قرارًا:',
    `⚠️ جوهر الخلاف المقترح: ${brief.coreDisagreement}`,
    `👤 احتياج الطرف الأول: ${brief.sideA.needs} (قيد: ${brief.sideA.constraint})`,
    '❔ لا توجد إفادة مؤكدة من الطرف الآخر ضمن المراجعة دي.',
  ];
  if (brief.middleOption) parts.push(`🤝 اقتراح للمراجعة: ${brief.middleOption.action} (${brief.middleOption.owner}، ${brief.middleOption.by})`);
  return parts.join('\n');
}
