/**
 * #296: turning vote reasons into the CEO's mediation brief.
 *
 * A split vote used to end as a bare `escalated_to_ceo` status: nobody was told, and the reasons
 * voters wrote down were never read. This module builds the same `MediationBrief` shape #295
 * established (agreements, core disagreement, middle option) deterministically from the ballots,
 * so an escalation always carries a reviewable brief even with no model available. A model may
 * enrich the brief at delivery time, but its output must pass the #295 validator or the
 * deterministic brief stands; the status decision itself stays numeric in consensus-summary.
 */
import { parseMediationBrief, renderBriefNotice, type MediationBrief } from './mediation-brief';

export interface ConsensusBriefVote {
  voterChatId: string;
  optionKey: string;
  weight: number;
  reason: string | null;
}

export interface ConsensusBriefInput {
  topic: string;
  options: ReadonlyArray<{ key: string; label: string }>;
  votes: readonly ConsensusBriefVote[];
  eligibleVoters: readonly string[];
  winner: string | null;
  quorumRatio?: number;
  deadlineAt?: number | null;
}

interface Camp {
  optionKey: string;
  label: string;
  weight: number;
  reasons: string[];
  topReason: string | null;
}

const clean = (value: string): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 240);

function camps(input: ConsensusBriefInput): Camp[] {
  const labelOf = new Map(input.options.map((option) => [option.key, option.label]));
  const byOption = new Map<string, Camp>();
  for (const vote of input.votes) {
    const camp = byOption.get(vote.optionKey) ?? {
      optionKey: vote.optionKey,
      label: labelOf.get(vote.optionKey) ?? vote.optionKey,
      weight: 0,
      reasons: [],
      topReason: null,
    };
    camp.weight += vote.weight;
    const reason = vote.reason?.trim() ? clean(vote.reason) : null;
    if (reason) camp.reasons.push(reason);
    byOption.set(vote.optionKey, camp);
  }
  const ordered = [...byOption.values()];
  for (const camp of ordered) {
    // The heaviest camp's first stated reason is its crux; ties keep ballot order.
    camp.topReason = camp.reasons[0] ?? null;
  }
  return ordered.toSorted((a, b) => b.weight - a.weight);
}

/** The dissenting camp whose reasons the CEO most needs to see: heaviest weight against the outcome. */
function cruxCamp(ordered: Camp[], winner: string | null): Camp | null {
  if (winner !== null) return ordered.find((camp) => camp.optionKey !== winner) ?? null;
  return ordered[1] ?? ordered[0] ?? null;
}

/**
 * Builds a validator-clean brief from the ballots alone. Agreements state only facts every camp
 * already shares (the topic, the options on the table, how many voted); the disagreement names
 * the crux camp's stated reason when one exists.
 */
export function buildConsensusBrief(input: ConsensusBriefInput): MediationBrief {
  const ordered = camps(input);
  const leading = ordered[0] ?? null;
  const crux = cruxCamp(ordered, input.winner);
  const quorumPct = Math.round((input.quorumRatio ?? 0.6) * 100);
  const coreDisagreement = crux?.topReason
    ? `«${crux.label}» camp: ${crux.topReason}`
    : input.winner !== null
      ? `Dissent against «${leading?.label ?? input.winner}» was cast without a stated reason`
      : `No option reached the ${quorumPct}% quorum and no dissenting reason was stated`;
  const by = input.deadlineAt ? new Date(input.deadlineAt).toISOString().slice(0, 10) : 'next working day';
  const candidate = {
    agreements: [
      `Topic on the table: ${clean(input.topic)}`,
      `${input.votes.length} of ${input.eligibleVoters.length} eligible voters cast a ballot`,
      `Options considered: ${input.options.map((option) => option.label).join(' / ')}`,
    ],
    coreDisagreement,
    sideA: {
      needs: leading ? `Adopt «${leading.label}»${leading.topReason ? `: ${leading.topReason}` : ''}` : 'Reach a decision the team can execute',
      constraint: leading ? `Holds ${leading.weight} of the cast weight` : 'No ballot was cast',
    },
    sideB: crux && crux !== leading
      ? {
          needs: `Adopt «${crux.label}»${crux.topReason ? `: ${crux.topReason}` : ''}`,
          constraint: `Holds ${crux.weight} of the cast weight`,
        }
      : null,
    middleOption: crux && leading && crux !== leading
      ? {
          action: `Adopt «${leading.label}» while addressing the «${crux.label}» camp's stated concern`,
          owner: 'CEO',
          by,
        }
      : { action: 'CEO decides between the options on the table', owner: 'CEO', by },
    confidence: ordered.some((camp) => camp.topReason) ? 'medium' : 'low',
  };
  const brief = parseMediationBrief(candidate);
  if (brief) return brief;
  // Unreachable for well-formed inputs; the fallback keeps the escalation reviewable regardless.
  return {
    agreements: candidate.agreements,
    coreDisagreement,
    sideA: candidate.sideA,
    sideB: candidate.sideB,
    middleOption: candidate.middleOption,
    confidence: 'low',
  };
}

export type ConsensusNoticeKind = 'escalation' | 'dissent' | 'deadline_reminder' | 'deadline_escalation' | 'parked';

const NOTICE_HEADERS: Record<ConsensusNoticeKind, string> = {
  escalation: '⚠️ تصعيد تصويت فريق بدون إجماع',
  dissent: '⚠️ إجماع مع اعتراض جوهري',
  deadline_reminder: '⏰ اقتراب موعد انتهاء تصويت فريق',
  deadline_escalation: '⚠️ انتهت مهلة تصويت فريق وتم التصعيد',
  parked: '🅿️ تصويت فريق متوقف بأمان بانتظار قرارك',
};

/** Renders the CEO notice for one consensus event; the brief body reuses the #295 renderer. */
export function renderConsensusNotice(input: {
  kind: ConsensusNoticeKind;
  topic: string;
  brief: MediationBrief | null;
  winningLabel?: string | null;
  dissentRatio?: number;
  dissentBlocker?: string | null;
  deadlineAt?: number | null;
}): string {
  const parts = [`${NOTICE_HEADERS[input.kind]}: ${clean(input.topic)}`];
  if (input.winningLabel) parts.push(`🏆 الخيار الفائز: ${input.winningLabel}`);
  if (input.dissentRatio !== undefined && input.dissentRatio > 0) {
    parts.push(`📊 نسبة الاعتراض: ${Math.round(input.dissentRatio * 100)}% من الوزن المصوَّت`);
  }
  if (input.dissentBlocker) parts.push(`⛔ العائق المذكور: ${clean(input.dissentBlocker)}`);
  if (input.deadlineAt) parts.push(`🗓️ الموعد النهائي: ${new Date(input.deadlineAt).toISOString()}`);
  if (input.brief) parts.push(renderBriefNotice(input.brief));
  return parts.join('\n');
}
