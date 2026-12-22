import { ruleTextValuesIssue } from '../domain/conditional-rules';
import { publishVersion } from '../prompts/publish';
import type { PromptVersionStore } from '../prompts/prompt-versions';
import { validateProposalInput } from './distiller';
import { parseRouterPreference } from './router-preferences';
import { flywheelBulletHash, type FlywheelStore } from './flywheel-store';
import type { LessonGate, LessonGateVerdict } from './lesson-gate';
import {
  scrubFlywheelText,
  type FlywheelLesson,
  type FlywheelProposal,
  type LessonGateRecord,
  type LessonMechanism,
} from './types';
import type { FlywheelCatalogEmission } from './worker';

/**
 * #458 slice 2 — human-gated apply. The owner approves a distilled proposal
 * into a live surface:
 *
 * - prompt / tone proposals publish a NEW tenant prompt version (full copy
 *   of the pointed version plus a dated lesson section; the pointer flip is
 *   the only mutation, rollback is a pointer move — #570/#606 semantics),
 * - brand-memory proposals become workbook enforced rules (the live lesson
 *   injection surface, FL-065 human-gated like rule compaction),
 * - knowledge proposals ingest a brand-knowledge source,
 * - router proposals with an allowlisted structured preference
 *   (`router:tier-floor:<tier>` / `router:tier-ceiling:<tier>`) apply as
 *   revertible tier-preference lessons (#458 slice 3); any other router
 *   proposal stays a manual outcome instead of pretending to apply.
 *
 * Every apply passes the evaluation-fixture gate first (fail-closed;
 * override needs a recorded reason), dedupes against active lessons, and
 * surfaces contradicting lessons for the owner to acknowledge. Applied
 * lessons are then watched by the judge: worsening failure-class rates
 * flag a regression gap with a rollback suggestion — never an auto-revert.
 */

export type FlywheelApplyErrorCode =
  | 'not_found' | 'already_applied' | 'proposal_rejected' | 'invalid_bullet'
  | 'duplicate_active_lesson' | 'conflict_unacknowledged' | 'override_reason_required'
  | 'apply_unavailable' | 'lesson_not_found' | 'lesson_not_active';

export class FlywheelApplyError extends Error {
  constructor(readonly code: FlywheelApplyErrorCode, message: string, readonly conflicts?: LessonConflict[]) {
    super(message);
    this.name = 'FlywheelApplyError';
  }
}

export interface LessonConflict {
  lessonId?: string;
  source: 'lesson' | 'workbook' | 'persona';
  text: string;
  kind: 'contradiction' | 'same_failure_class';
}

export interface ApplyProposalInput {
  actor: string;
  editedBullet?: string;
  reviewByDays?: number;
  overrideGate?: boolean;
  overrideReason?: string;
  acknowledgeConflicts?: boolean;
}

export type ApplyOutcome =
  | { kind: 'applied'; lesson: FlywheelLesson; proposal: FlywheelProposal; conflicts: LessonConflict[] }
  | { kind: 'gate_blocked'; gate: LessonGateVerdict; proposal: FlywheelProposal }
  | { kind: 'manual'; proposal: FlywheelProposal; detail: string };

export interface WorkbookLike {
  getWorkbook(): { enforcedRules: string[] };
  addEnforcedRule(rule: string): void;
  removeEnforcedRule(rule: string): boolean;
}

export interface KnowledgeLike {
  ingest(input: { brandId: string; type: 'text' | 'faq' | 'csv'; locator: string; content: string; authority: 'official' | 'working' | 'external' }): Promise<{ sourceId: string; versionId: string; changed: boolean }>;
  retireSource(brandId: string, sourceId: string): boolean;
}

export interface FlywheelApplyDeps {
  store: FlywheelStore;
  brandId: string;
  promptVersions?: Pick<PromptVersionStore, 'pointedVersion' | 'createVersion' | 'getVersion' | 'movePointer'>;
  workbook?: WorkbookLike;
  knowledge?: KnowledgeLike;
  persona: () => { systemPrompt: string; rules: string[] };
  gate: LessonGate;
  emitCatalog?: (emission: FlywheelCatalogEmission) => void;
  now?: () => number;
}

export const DEFAULT_REVIEW_BY_DAYS = 30;
export const BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Post-apply evaluation needs at least this many judged turns before it may flag. */
export const REGRESSION_MIN_JUDGED = 5;
export const REGRESSION_MIN_FAILURES = 2;

// Mirrors the #606 tenant-layer serialization (system prompt, then the rules
// block) so a version this slice publishes parses identically once the
// wiring half lands. The marker string is the contract.
const PERSONA_RULES_MARKER = '<<<persona-rules>>>';

export function serializePersonaForLesson(persona: { systemPrompt: string; rules: string[] }): string {
  const rules = persona.rules.map((rule) => `- ${rule}`).join('\n');
  return `${persona.systemPrompt.trim()}\n\n${PERSONA_RULES_MARKER}\n${rules}`;
}

export function parsePersonaForLesson(content: string): { systemPrompt: string; rules: string[] } {
  const markerAt = content.indexOf(`\n${PERSONA_RULES_MARKER}`);
  if (markerAt < 0) return { systemPrompt: content.trim(), rules: [] };
  const rules: string[] = [];
  for (const line of content.slice(markerAt + PERSONA_RULES_MARKER.length + 1).split('\n')) {
    if (line.startsWith('- ')) rules.push(line.slice(2));
    else if (line.trim() && rules.length > 0) rules[rules.length - 1] += `\n${line}`;
  }
  return { systemPrompt: content.slice(0, markerAt).trim(), rules };
}

function lessonSectionHeader(failureClass: string, at: number): string {
  return `## Flywheel lesson ${new Date(at).toISOString().slice(0, 10)} (${failureClass})`;
}

/** Append the dated lesson section; the previous content survives verbatim as a prefix (full-copy semantics). */
export function appendLessonSection(content: string, failureClass: string, bullet: string, at: number): string {
  return `${content.trimEnd()}\n\n${lessonSectionHeader(failureClass, at)}\n- ${bullet}\n`;
}

/** Remove one lesson's dated section (supersede / pointer-moved revert). Sections are matched by their exact bullet line under a flywheel header. */
export function removeLessonSection(content: string, bullet: string): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith('## Flywheel lesson ')) {
      skipping = false;
      out.push(line);
      continue;
    }
    if (line === `- ${bullet}`) {
      // Drop the bullet and its header (the last pushed line).
      if (out.length > 0 && (out[out.length - 1] ?? '').startsWith('## Flywheel lesson ')) out.pop();
      skipping = true;
      continue;
    }
    if (skipping && line.trim() === '') continue;
    skipping = false;
    out.push(line);
  }
  return `${out.join('\n').trimEnd()}\n`;
}

const NEGATION_TOKENS = new Set(['never', 'not', 'no', "don't", 'dont', 'avoid', 'without', 'only', 'لا', 'مش', 'ممنوع', 'بدون']);
const AFFIRMATION_TOKENS = new Set(['always', 'freely', 'must', 'every', 'دايما', 'دائمًا', 'لازم']);
const STOPWORDS = new Set(['the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'it', 'when', 'with', 'them', 'they', 'you', 'your']);

function contentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}']+/u)) {
    const token = raw.trim();
    if (token.length < 3 || STOPWORDS.has(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

function polarity(text: string): 'negative' | 'affirmative' | 'neutral' {
  const tokens = contentTokens(text);
  let negative = false;
  let affirmative = false;
  for (const token of tokens) {
    if (NEGATION_TOKENS.has(token)) negative = true;
    if (AFFIRMATION_TOKENS.has(token)) affirmative = true;
  }
  if (negative && !affirmative) return 'negative';
  if (affirmative && !negative) return 'affirmative';
  return 'neutral';
}

/**
 * Deterministic conflict scan: high token overlap with opposing polarity is
 * a contradiction; an active lesson for the same failure class is a
 * supersede candidate. The owner acknowledges either before apply proceeds.
 */
export function findLessonConflicts(input: {
  bullet: string;
  failureClass: string;
  activeLessons: FlywheelLesson[];
  workbookRules: string[];
  personaRules: string[];
}): LessonConflict[] {
  const conflicts: LessonConflict[] = [];
  const bulletTokens = contentTokens(input.bullet);
  const bulletPolarity = polarity(input.bullet);
  const check = (text: string, source: LessonConflict['source'], lessonId?: string) => {
    const tokens = contentTokens(text);
    if (tokens.size === 0 || bulletTokens.size === 0) return;
    let shared = 0;
    for (const token of bulletTokens) if (tokens.has(token)) shared += 1;
    const jaccard = shared / (bulletTokens.size + tokens.size - shared);
    const otherPolarity = polarity(text);
    if (jaccard >= 0.35 && bulletPolarity !== 'neutral' && otherPolarity !== 'neutral' && bulletPolarity !== otherPolarity) {
      conflicts.push({ ...(lessonId ? { lessonId } : {}), source, text, kind: 'contradiction' });
    }
  };
  for (const lesson of input.activeLessons) {
    if (lesson.failureClass === input.failureClass) {
      conflicts.push({ lessonId: lesson.id, source: 'lesson', text: lesson.bullet, kind: 'same_failure_class' });
    } else {
      check(lesson.bullet, 'lesson', lesson.id);
    }
  }
  for (const rule of input.workbookRules) check(rule, 'workbook');
  for (const rule of input.personaRules) check(rule, 'persona');
  return conflicts;
}

function mechanismFor(proposal: FlywheelProposal): LessonMechanism | 'manual' {
  switch (proposal.targetSurface) {
    case 'prompt': return 'prompt_version';
    case 'tone': return 'prompt_version';
    case 'brand_memory': return 'workbook_rule';
    case 'knowledge': return 'knowledge_entry';
    case 'router': return parseRouterPreference(proposal.targetRef) ? 'router_preference' : 'manual';
    default: return 'manual';
  }
}

export class FlywheelApplyService {
  private deps: FlywheelApplyDeps;
  private now: () => number;

  constructor(deps: FlywheelApplyDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  private audit(input: { proposalId: string; lessonId?: string; action: Parameters<FlywheelStore['recordLessonAudit']>[0]['action']; actor: string; detail: string }): void {
    this.deps.store.recordLessonAudit({
      brandId: this.deps.brandId,
      proposalId: input.proposalId,
      ...(input.lessonId ? { lessonId: input.lessonId } : {}),
      action: input.action,
      actor: input.actor,
      detail: input.detail,
      at: this.now(),
    });
  }

  async applyProposal(proposalId: string, input: ApplyProposalInput): Promise<ApplyOutcome> {
    const { store, brandId } = this.deps;
    const proposal = store.getProposal(proposalId);
    if (!proposal || proposal.brandId !== brandId) throw new FlywheelApplyError('not_found', 'Flywheel proposal not found');
    if (proposal.state === 'applied') throw new FlywheelApplyError('already_applied', 'This proposal was already applied; double-apply is refused');
    if (proposal.state === 'rejected') throw new FlywheelApplyError('proposal_rejected', 'A rejected proposal cannot be applied');

    const bullet = (input.editedBullet ?? proposal.bullet).trim();
    try {
      validateProposalInput({ scope: proposal.scope, targetSurface: proposal.targetSurface, bullet, expectedEffect: proposal.expectedEffect, risk: proposal.risk });
    } catch (error) {
      throw new FlywheelApplyError('invalid_bullet', error instanceof Error ? error.message : 'Invalid lesson bullet');
    }
    const valuesIssue = ruleTextValuesIssue(bullet);
    if (valuesIssue) throw new FlywheelApplyError('invalid_bullet', valuesIssue);

    const mechanism = mechanismFor(proposal);
    if (mechanism === 'manual') {
      const detail = 'This router proposal carries no allowlisted tier preference (router:tier-floor:<tier> or router:tier-ceiling:<tier>), so it cannot apply automatically; approval is recorded for manual routing work.';
      store.reviewProposal(proposal.id, 'reviewed', detail, this.now());
      this.audit({ proposalId: proposal.id, action: 'manual', actor: input.actor, detail });
      const updated = store.getProposal(proposal.id);
      return { kind: 'manual', proposal: updated ?? proposal, detail };
    }
    if (mechanism === 'prompt_version' && !this.deps.promptVersions) {
      throw new FlywheelApplyError('apply_unavailable', 'The prompt-version store is not wired in this runtime profile');
    }
    if (mechanism === 'workbook_rule' && !this.deps.workbook) {
      throw new FlywheelApplyError('apply_unavailable', 'The learning workbook is not wired in this runtime profile');
    }
    if (mechanism === 'knowledge_entry' && !this.deps.knowledge) {
      throw new FlywheelApplyError('apply_unavailable', 'Brand knowledge is not wired in this runtime profile');
    }

    const activeLessons = store.listLessons({ brandId, state: 'active' });
    const bulletHash = flywheelBulletHash(proposal.failureClass, bullet);
    const duplicate = activeLessons.find((lesson) => flywheelBulletHash(lesson.failureClass, lesson.bullet) === bulletHash);
    if (duplicate) throw new FlywheelApplyError('duplicate_active_lesson', 'An identical lesson is already active');

    const persona = this.deps.persona();
    const conflicts = findLessonConflicts({
      bullet,
      failureClass: proposal.failureClass,
      activeLessons,
      workbookRules: this.deps.workbook?.getWorkbook().enforcedRules ?? [],
      personaRules: persona.rules,
    });
    if (conflicts.length > 0 && !input.acknowledgeConflicts) {
      throw new FlywheelApplyError('conflict_unacknowledged', 'The bullet conflicts with active guidance; acknowledge the conflicts to apply and supersede', conflicts);
    }

    // Gate: replay critical fixtures under the candidate persona.
    const candidatePersona = mechanism === 'prompt_version'
      ? parsePersonaForLesson(appendLessonSection(this.currentTenantContent(persona), proposal.failureClass, bullet, this.now()))
      : mechanism === 'workbook_rule'
        ? { systemPrompt: persona.systemPrompt, rules: [...persona.rules, bullet] }
        : { systemPrompt: persona.systemPrompt, rules: [...persona.rules] };
    const gateVerdict = await this.deps.gate({ bullet, candidatePersona, approvedPersona: persona });
    const overridden = gateVerdict.outcome !== 'pass' && input.overrideGate === true;
    if (gateVerdict.outcome !== 'pass' && !input.overrideGate) {
      this.audit({
        proposalId: proposal.id, action: 'gate_blocked', actor: input.actor,
        detail: `${gateVerdict.outcome}: ${gateVerdict.detail}${gateVerdict.failingCaseIds.length ? ` (${gateVerdict.failingCaseIds.join(', ')})` : ''}`,
      });
      return { kind: 'gate_blocked', gate: gateVerdict, proposal };
    }
    if (overridden && !(input.overrideReason && input.overrideReason.trim().length >= 10)) {
      throw new FlywheelApplyError('override_reason_required', 'Overriding the evaluation gate requires a reason of at least 10 characters');
    }
    const gateRecord: LessonGateRecord = { ...gateVerdict, overridden };

    const appliedAt = this.now();
    const reviewByDays = Math.max(1, Math.min(input.reviewByDays ?? DEFAULT_REVIEW_BY_DAYS, 365));
    const baseline = store.failureStats({
      brandId, failureClass: proposal.failureClass,
      since: appliedAt - BASELINE_WINDOW_MS, until: appliedAt,
    });

    let promptVersionId: string | undefined;
    let previousVersionId: string | undefined;
    let workbookRule: string | undefined;
    let knowledgeSourceId: string | undefined;
    let routerPreference: FlywheelLesson['routerPreference'];

    if (mechanism === 'prompt_version') {
      const promptVersions = this.deps.promptVersions;
      if (!promptVersions) throw new FlywheelApplyError('apply_unavailable', 'The prompt-version store is not wired');
      const pointed = promptVersions.pointedVersion(brandId, 'tenant');
      previousVersionId = pointed?.id;
      let base = this.currentTenantContent(persona);
      // Supersede: same-class active lessons leave the new version's text.
      for (const conflict of conflicts) {
        if (conflict.kind === 'same_failure_class') base = removeLessonSection(base, conflict.text);
      }
      const content = appendLessonSection(base, proposal.failureClass, bullet, appliedAt);
      const draft = promptVersions.createVersion({ scopeId: brandId, layer: 'tenant', content, now: appliedAt });
      const published = await publishVersion(promptVersions, { versionId: draft.id, now: appliedAt });
      if (!published.published) {
        this.audit({ proposalId: proposal.id, action: 'gate_blocked', actor: input.actor, detail: `publish gate: ${published.detail ?? published.reason ?? 'refused'}` });
        return { kind: 'gate_blocked', gate: { outcome: 'inconclusive', failingCaseIds: [], detail: published.detail ?? 'publish gate refused the version' }, proposal };
      }
      promptVersionId = draft.id;
    } else if (mechanism === 'workbook_rule') {
      const workbook = this.deps.workbook;
      if (!workbook) throw new FlywheelApplyError('apply_unavailable', 'The learning workbook is not wired');
      workbook.addEnforcedRule(bullet);
      workbookRule = bullet;
    } else if (mechanism === 'router_preference') {
      // The preference lives on the lesson row; the moderator resolves
      // active lessons per turn, so reverting the lesson removes it.
      routerPreference = parseRouterPreference(proposal.targetRef);
      if (!routerPreference) throw new FlywheelApplyError('apply_unavailable', 'Router preference target is not allowlisted');
    } else {
      const knowledge = this.deps.knowledge;
      if (!knowledge) throw new FlywheelApplyError('apply_unavailable', 'Brand knowledge is not wired');
      const ingested = await knowledge.ingest({
        brandId, type: 'text', locator: `flywheel:${proposal.id}`,
        content: bullet, authority: 'working',
      });
      knowledgeSourceId = ingested.sourceId;
    }

    // Superseded lessons leave their surfaces now that the replacement is live.
    for (const conflict of conflicts) {
      if (conflict.kind !== 'same_failure_class' || !conflict.lessonId) continue;
      const superseded = store.getLesson(conflict.lessonId);
      if (!superseded || superseded.state !== 'active') continue;
      if (superseded.mechanism === 'workbook_rule' && superseded.workbookRule) this.deps.workbook?.removeEnforcedRule(superseded.workbookRule);
      if (superseded.mechanism === 'knowledge_entry' && superseded.knowledgeSourceId) this.deps.knowledge?.retireSource(brandId, superseded.knowledgeSourceId);
      store.updateLesson(superseded.id, { state: 'superseded' });
      this.audit({ proposalId: superseded.proposalId, lessonId: superseded.id, action: 'superseded', actor: input.actor, detail: `Superseded by proposal ${proposal.id} (${proposal.failureClass})` });
    }

    const lesson = store.recordLesson({
      brandId,
      proposalId: proposal.id,
      failureClass: proposal.failureClass,
      scope: proposal.scope,
      targetSurface: proposal.targetSurface,
      mechanism,
      bullet,
      appliedBy: input.actor,
      appliedAt,
      reviewBy: appliedAt + reviewByDays * 24 * 60 * 60 * 1000,
      ...(promptVersionId ? { promptVersionId } : {}),
      ...(previousVersionId ? { previousVersionId } : {}),
      ...(workbookRule ? { workbookRule } : {}),
      ...(knowledgeSourceId ? { knowledgeSourceId } : {}),
      ...(routerPreference ? { routerPreference } : {}),
      baseline,
      gate: gateRecord,
      evidenceTurnIds: proposal.evidenceTurnIds,
    });
    const applied = store.markProposalApplied(proposal.id, appliedAt) ?? proposal;
    if (overridden) {
      this.audit({
        proposalId: proposal.id, lessonId: lesson.id, action: 'gate_overridden', actor: input.actor,
        detail: `Gate ${gateVerdict.outcome} overridden: ${scrubFlywheelText(input.overrideReason ?? '')}`,
      });
    }
    this.audit({
      proposalId: proposal.id, lessonId: lesson.id, action: 'applied', actor: input.actor,
      detail: `Applied as ${mechanism} for ${proposal.failureClass}; gate ${gateRecord.outcome}${overridden ? ' (overridden)' : ''}; baseline ${baseline.failures}/${baseline.judged} failures`,
    });
    this.deps.emitCatalog?.({
      event: 'flywheel.proposal_applied',
      data: { proposalId: proposal.id, lessonId: lesson.id, mechanism, failureClass: proposal.failureClass },
    });
    return { kind: 'applied', lesson, proposal: applied, conflicts };
  }

  private currentTenantContent(persona: { systemPrompt: string; rules: string[] }): string {
    const pointed = this.deps.promptVersions?.pointedVersion(this.deps.brandId, 'tenant');
    return pointed?.content ?? serializePersonaForLesson(persona);
  }

  async revertLesson(lessonId: string, input: { actor: string; reason?: string }): Promise<FlywheelLesson> {
    const { store, brandId } = this.deps;
    const lesson = store.getLesson(lessonId);
    if (!lesson || lesson.brandId !== brandId) throw new FlywheelApplyError('lesson_not_found', 'Flywheel lesson not found');
    if (lesson.state !== 'active') throw new FlywheelApplyError('lesson_not_active', 'Only an active lesson can be reverted');
    const now = this.now();

    if (lesson.mechanism === 'prompt_version') {
      const promptVersions = this.deps.promptVersions;
      if (!promptVersions) throw new FlywheelApplyError('apply_unavailable', 'The prompt-version store is not wired');
      const pointed = promptVersions.pointedVersion(brandId, 'tenant');
      if (pointed && lesson.promptVersionId && pointed.id === lesson.promptVersionId && lesson.previousVersionId) {
        promptVersions.movePointer({ scopeId: brandId, layer: 'tenant', versionId: lesson.previousVersionId, now });
      } else if (pointed) {
        // The pointer moved since (a newer lesson published): revert by
        // publishing the current text minus this lesson's section.
        const content = removeLessonSection(pointed.content, lesson.bullet);
        const draft = promptVersions.createVersion({ scopeId: brandId, layer: 'tenant', content, now });
        const published = await publishVersion(promptVersions, { versionId: draft.id, now });
        if (!published.published) throw new FlywheelApplyError('apply_unavailable', `Revert publish refused: ${published.detail ?? published.reason ?? 'gate'}`);
      }
    } else if (lesson.mechanism === 'workbook_rule') {
      if (lesson.workbookRule) this.deps.workbook?.removeEnforcedRule(lesson.workbookRule);
    } else if (lesson.knowledgeSourceId) {
      this.deps.knowledge?.retireSource(brandId, lesson.knowledgeSourceId);
    }

    const reverted = store.updateLesson(lesson.id, { state: 'reverted', revertedAt: now, revertedBy: input.actor }) ?? lesson;
    this.audit({
      proposalId: lesson.proposalId, lessonId: lesson.id, action: 'reverted', actor: input.actor,
      detail: `Reverted ${lesson.mechanism} lesson for ${lesson.failureClass}${input.reason ? `: ${scrubFlywheelText(input.reason)}` : ''}`,
    });
    this.deps.emitCatalog?.({
      event: 'flywheel.lesson_reverted',
      data: { proposalId: lesson.proposalId, lessonId: lesson.id, mechanism: lesson.mechanism },
    });
    return reverted;
  }

  /**
   * Post-apply watch: compare each active lesson's failure-class rate since
   * apply against its captured baseline. A worse rate with enough judged
   * turns flags a regression (audit + catalog + gaps suggestion) — the
   * owner decides on rollback; nothing auto-reverts. Lessons past their
   * review date flag review-due once.
   */
  evaluateLessons(): { regressionsFlagged: string[]; reviewDue: string[] } {
    const { store, brandId } = this.deps;
    const now = this.now();
    const regressionsFlagged: string[] = [];
    const reviewDue: string[] = [];
    for (const lesson of store.listLessons({ brandId, state: 'active' })) {
      if (lesson.regressionSuspectedAt === undefined) {
        const post = store.failureStats({ brandId, failureClass: lesson.failureClass, since: lesson.appliedAt, until: now + 1 });
        const baselineRate = lesson.baseline.judged > 0 ? lesson.baseline.failures / lesson.baseline.judged : 0;
        const postRate = post.judged > 0 ? post.failures / post.judged : 0;
        if (post.judged >= REGRESSION_MIN_JUDGED && post.failures >= REGRESSION_MIN_FAILURES && postRate > baselineRate) {
          store.updateLesson(lesson.id, { regressionSuspectedAt: now });
          this.audit({
            proposalId: lesson.proposalId, lessonId: lesson.id, action: 'regression_flagged', actor: 'flywheel-judge',
            detail: `Failure rate for ${lesson.failureClass} rose from ${lesson.baseline.failures}/${lesson.baseline.judged} to ${post.failures}/${post.judged} after apply; rollback suggested, owner decides`,
          });
          this.deps.emitCatalog?.({
            event: 'flywheel.lesson_regression_flagged',
            data: { proposalId: lesson.proposalId, lessonId: lesson.id, failureClass: lesson.failureClass },
          });
          regressionsFlagged.push(lesson.id);
        }
      }
      if (now > lesson.reviewBy && lesson.reviewDueAt === undefined) {
        store.updateLesson(lesson.id, { reviewDueAt: now });
        this.audit({
          proposalId: lesson.proposalId, lessonId: lesson.id, action: 'review_due', actor: 'flywheel-judge',
          detail: `Lesson review date passed (${new Date(lesson.reviewBy).toISOString().slice(0, 10)}); keep or revert`,
        });
        reviewDue.push(lesson.id);
      }
    }
    return { regressionsFlagged, reviewDue };
  }
}
