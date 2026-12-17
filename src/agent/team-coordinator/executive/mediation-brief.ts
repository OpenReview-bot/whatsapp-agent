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

/**
 * The CEO notice, built only from the brief: the three parts, then at most two alternatives derived
 * from it. Never a peer's words, because that chat is private.
 */
export function renderBriefNotice(brief: MediationBrief, headline: string): string {
  const parts: string[] = [headline];
  if (brief.agreements.length > 0) {
    parts.push('✅ المتفق عليه:', ...brief.agreements.map((entry) => `  - ${entry}`));
  }
  parts.push(`⚠️ جوهر الخلاف: ${brief.coreDisagreement}`);
  parts.push(`👤 ${brief.sideA.needs} (قيد: ${brief.sideA.constraint})`);
  if (brief.sideB) parts.push(`👤 ${brief.sideB.needs} (قيد: ${brief.sideB.constraint})`);
  else parts.push('❔ الطرف الآخر لم يُسأل بعد.');
  if (brief.middleOption) parts.push(`🤝 حل وسط: ${brief.middleOption.action} — ${brief.middleOption.owner} بحلول ${brief.middleOption.by}`);
  return parts.join('\n');
}

/** The two alternatives the owner may pick, derived from the brief rather than hard-coded. */
export function briefOptions(brief: MediationBrief, peerLabel: string): { optionA: string; optionB: string } {
  const optionA = brief.middleOption
    ? `${brief.middleOption.action} (${brief.middleOption.owner}, ${brief.middleOption.by})`
    : `متابعة مباشرة مع ${peerLabel} على: ${brief.coreDisagreement}`;
  const optionB = brief.sideB ? `إعادة إسناد ما يحتاجه ${peerLabel} لعضو آخر` : `سؤال ${peerLabel} عن احتياجه وقيده قبل أي قرار`;
  return { optionA: optionA.slice(0, MAX_LINE), optionB: optionB.slice(0, MAX_LINE) };
}
