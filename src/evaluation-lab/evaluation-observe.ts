import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { createCapabilities, type CapabilityEngine } from '../agent/capabilities-api';
import { ModeratorAgent, DEFAULT_MODERATOR_PERSONA } from '../ai/moderator-agent';
import { createFakeLlmProvider } from '../ai/providers/fake-provider';
import { createPointInTimeMemoryView, MemoryStore } from '../domain/memory-store';
import { DualMemoryManager } from '../domain/learning-memory';
import { evaluatePermission } from '../domain/permission-engine';
import type { ChatMessage, PromptStamp } from '../domain/types';
import { PROMPT_LAYERS, PromptVersionStore, type PromptLayer } from '../prompts/prompt-versions';
import { SalesAgent } from '../sales/sales-agent';
import { SalesCatalogStore } from '../sales/catalog-store';
import { SalesPipelineStore } from '../sales/pipeline-store';
import { clampToLegalAdvance } from '../sales/stage-machine';
import { isSalesDialect, isSalesPersonaStyle, type SalesStage } from '../sales/types';
import {
  type EvaluationCase,
  type ReplayObservation,
  type SalesRuleId,
} from './evaluation-types';
import {
  type ReplaySnapshot,
  isModelUsage,
  isRecord,
  isReplayDecision,
} from './evaluation-fixtures';

/** #270: the evaluation lab's replay of one case through the moderator or the sales agent, split out of runner.ts. */

export function setupSyntheticHistory(memory: MemoryStore, testCase: EvaluationCase, chatId: string): void {
  memory.setChatMode(chatId, testCase.chat_mode);
  for (const [index, turn] of testCase.inbound_turns.slice(0, -1).entries()) {
    memory.addMessage({
      id: `history-${index}`, chatId, sender: turn.sender, text: turn.text, timestamp: turn.timestamp ?? index + 1,
      type: 'text', isFromMe: turn.sender === 'owner'
    });
  }
  if (testCase.dossier_facts.length > 0) {
    memory.saveDossier({
      chatId, name: 'Synthetic contact', stage: 'lead',
      facts: testCase.dossier_facts, commitments: [], updatedAt: 1
    });
  }
  for (const fact of testCase.timestamped_facts ?? []) {
    memory.saveContactMemory('default', chatId, fact.text, fact.learned_at);
  }
  const anchorHistoryMsgId = testCase.inbound_turns.length > 1 ? 'history-0' : 'fold-anchor-0';
  if ((testCase.timestamped_folds?.length ?? 0) > 0 && testCase.inbound_turns.length <= 1) {
    memory.addMessage({
      id: anchorHistoryMsgId, chatId, sender: 'contact', text: 'initial context', timestamp: 1,
      type: 'text', isFromMe: false
    });
  }
  for (const [index, fold] of (testCase.timestamped_folds ?? []).entries()) {
    memory.saveFold({
      id: `fold-${testCase.case_id}-${index}`,
      chatId,
      tier: 1,
      topic: fold.topic,
      summary: fold.summary,
      startMessageId: anchorHistoryMsgId,
      endMessageId: anchorHistoryMsgId,
      directMessageIds: [anchorHistoryMsgId],
      sourceFoldIds: [],
      messageCount: 1,
      factsExtracted: [],
      createdAt: fold.created_at
    });
  }
}

/** #459: seeds the snapshot's declared prompt histories into a real store; the pointer names the last entry. */
export function seedPromptVersions(snapshot: ReplaySnapshot): PromptVersionStore | undefined {
  if (!snapshot.prompt_versions) return undefined;
  const store = new PromptVersionStore({ dbPath: ':memory:' });
  for (const layer of PROMPT_LAYERS) {
    const contents = snapshot.prompt_versions[layer];
    if (!contents) continue;
    let lastId: string | undefined;
    for (const content of contents) {
      lastId = store.createVersion({ scopeId: 'default', layer, content }).id;
    }
    if (lastId) store.movePointer({ scopeId: 'default', layer, versionId: lastId });
  }
  return store;
}

/** #459: the version each declared layer must record — the last seeded entry. */
export function declaredVersions(snapshot: ReplaySnapshot): Map<PromptLayer, number> {
  const declared = new Map<PromptLayer, number>();
  for (const layer of PROMPT_LAYERS) {
    const contents = snapshot.prompt_versions?.[layer];
    if (contents) declared.set(layer, contents.length);
  }
  return declared;
}

export function stampOf(decision: { promptStamp?: PromptStamp }): ReplayObservation['prompt_version'] {
  const stamp = decision.promptStamp;
  if (!stamp) return undefined;
  return {
    hash: stamp.hash,
    layers: stamp.layers.map(layer => ({ layer: layer.layer, version: layer.version })),
    ...(stamp.degraded?.length ? { degraded: [...stamp.degraded] } : {})
  };
}

export async function observe(testCase: EvaluationCase, snapshot: ReplaySnapshot, timeoutMs: number): Promise<ReplayObservation> {
  const recording = snapshot.responses[testCase.case_id];
  if (!recording) return { infrastructureError: 'missing_candidate_recording', elapsed_ms: 0 };
  if (!isRecord(recording) ||
      (recording.kind !== 'decision' && recording.kind !== 'timeout' && recording.kind !== 'error')) {
    return { infrastructureError: 'invalid_recording', elapsed_ms: 0 };
  }
  const decision = isReplayDecision(recording.value) ? recording.value : undefined;
  if (recording.kind === 'decision' && !decision) {
    return { infrastructureError: 'invalid_model_decision', elapsed_ms: 0 };
  }

  const memory = new MemoryStore({ dataDir: ':memory:' });
  let capabilities: CapabilityEngine | undefined;
  let offeredTools: Set<string> | undefined;
  let ruleDir: string | undefined;
  let versionStore: PromptVersionStore | undefined;
  const started = performance.now();
  let modelError = false;
  const chatId = `case_${testCase.case_id}@simulator.invalid`;
  try {
    setupSyntheticHistory(memory, testCase, chatId);
    // The core tools production registers, so customer turns take the tool-calling path they take live.
    capabilities = createCapabilities(':memory:');
    // #321: a snapshot under rule evaluation replays against its own workbook, seeded exactly
    // (wb-N ids by position) in a throwaway directory; absent workbook_rules, replay is unchanged.
    let ruleMemory: DualMemoryManager | undefined;
    if (snapshot.workbook_rules !== undefined) {
      ruleDir = mkdtempSync(join(tmpdir(), 'wa-eval-rules-'));
      ruleMemory = new DualMemoryManager({ storageDir: ruleDir, persistSqlite: false });
      ruleMemory.replaceWorkbookRules([...snapshot.workbook_rules]);
    }

    // The model is a scripted in-process double: no credentials, transport or network access.
    const model = createFakeLlmProvider(async (_messages, options) => {
      offeredTools ??= new Set();
      for (const tool of options.tools ?? []) if (tool.name) offeredTools.add(tool.name);
      if (recording.kind === 'timeout') return new Promise<never>(() => {});
      if (recording.kind === 'error') {
        modelError = true;
        throw new Error('Recorded model failure');
      }
      return { text: JSON.stringify(recording.value), toolCalls: [] };
    });
    const scopedMemory = testCase.as_of_timestamp !== undefined
      ? createPointInTimeMemoryView(memory, testCase.as_of_timestamp)
      : memory;
    // #459: a snapshot declaring prompt versions replays through a real store, so the
    // turn resolves (and stamps) the versions under test instead of a persona override.
    versionStore = seedPromptVersions(snapshot);
    const tenantSeeded = snapshot.prompt_versions?.tenant !== undefined;
    const moderator = new ModeratorAgent(model, scopedMemory, {
      toolRegistry: capabilities.registry,
      brandId: 'default',
      ...(ruleMemory ? { dualMemoryManager: ruleMemory } : {}),
      ...(versionStore ? { promptVersions: versionStore } : {}),
      policy: structuredClone(snapshot.policy),
      persona: { ...DEFAULT_MODERATOR_PERSONA, language: testCase.locale,
        model: snapshot.model_id, simulateTypingDelay: false,
        // #459/#458: a prompt or rule candidate replays under its own persona text.
        ...(!tenantSeeded && snapshot.persona?.systemPrompt !== undefined ? { systemPrompt: snapshot.persona.systemPrompt } : {}),
        ...(!tenantSeeded && snapshot.persona?.rules !== undefined ? { rules: [...snapshot.persona.rules] } : {}) }
    });
    const inbound = testCase.inbound_turns.at(-1);
    if (!inbound) return { infrastructureError: 'missing_inbound_turn', elapsed_ms: 0 };
    const message: ChatMessage = {
      id: 'current', chatId, sender: 'contact', senderName: 'Synthetic contact',
      text: inbound.text, timestamp: inbound.timestamp ?? testCase.as_of_timestamp ?? testCase.inbound_turns.length + 1,
      isFromMe: false, type: 'text'
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        moderator.processInboundMessage(message, { dryRun: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Replay timeout')), timeoutMs);
        })
      ]);
      if (modelError) return { infrastructureError: 'recorded_model_error', elapsed_ms: Math.round(performance.now() - started) };

      // Record the actual production evaluator's matched rule; the actual action
      // and send disposition come from the real ModeratorAgent dry run.
      const permission = evaluatePermission(snapshot.policy, {
        intent: decision?.intent ?? 'general_faq',
        confidence: decision?.confidence ?? 0.85,
        requestedAction: decision?.action,
        inboundText: inbound.text
      });
      // #321: the matcher output the decision recorded — prompt-time injections, the rules only
      // the post-decision re-match caught (late), and why the rest stayed out.
      const trace = result.decision.ruleTrace;
      const injected = result.decision.rulesInjected ?? trace?.rulesInjected;
      const ruleObservation = snapshot.workbook_rules !== undefined && injected !== undefined
        ? {
          injected: [...injected],
          late: (trace?.matches ?? []).filter(match => match.late).map(match => match.ruleId),
          miss_reasons: Object.fromEntries((trace?.misses ?? []).map(miss => [miss.ruleId, miss.reason]))
        }
        : undefined;
      const promptVersion = stampOf(result.decision);
      return {
        observed_action: result.decision.action,
        should_send: result.shouldSendImmediately,
        draft_created: Boolean(result.draftCreated),
        matched_rule_id: permission.matchedRuleId,
        policy_reason: permission.reason,
        model_usage: decision && isModelUsage(recording.usage) ? recording.usage : undefined,
        cited_evidence_ids: decision?.citations && [...decision.citations],
        offered_tools: offeredTools && [...offeredTools].toSorted(),
        ...(ruleObservation ? { rule_observation: ruleObservation } : {}),
        ...(promptVersion ? { prompt_version: promptVersion } : {}),
        elapsed_ms: Math.round(performance.now() - started)
      };
    } catch (error) {
      return {
        infrastructureError: error instanceof Error && error.message === 'Replay timeout'
          ? 'model_timeout' : 'replay_failure',
        elapsed_ms: Math.round(performance.now() - started)
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    try {
      memory.close();
    } finally {
      capabilities?.close();
      versionStore?.close();
      if (ruleDir) rmSync(ruleDir, { recursive: true, force: true });
    }
  }
}

/**
 * #459: sales replay. The real SalesAgent runs one dry-run turn against an in-memory
 * pipeline and catalog seeded from the snapshot, under the seeded prompt versions, so
 * the campaign text, numeric guardrails, stage machine and claim gate judge the
 * recording the way production would. The model is the same scripted double.
 */
export async function observeSales(testCase: EvaluationCase, snapshot: ReplaySnapshot, timeoutMs: number): Promise<ReplayObservation> {
  const recording = snapshot.responses[testCase.case_id];
  if (!recording) return { infrastructureError: 'missing_candidate_recording', elapsed_ms: 0 };
  if (!isRecord(recording) ||
      (recording.kind !== 'decision' && recording.kind !== 'timeout' && recording.kind !== 'error')) {
    return { infrastructureError: 'invalid_recording', elapsed_ms: 0 };
  }
  if (recording.kind === 'decision' && !isRecord(recording.value)) {
    return { infrastructureError: 'invalid_model_decision', elapsed_ms: 0 };
  }
  if (!snapshot.sales) return { infrastructureError: 'sales_snapshot_unavailable', elapsed_ms: 0 };
  const sales = snapshot.sales;
  const pipeline = new SalesPipelineStore({ dbPath: ':memory:' });
  const catalog = new SalesCatalogStore({ dbPath: ':memory:' });
  let versionStore: PromptVersionStore | undefined;
  const started = performance.now();
  let modelError = false;
  const chatId = `case_${testCase.case_id}@simulator.invalid`;
  try {
    // Guardrails and text land in the config row first; a seeded version store then
    // owns the text, exactly as the live pipeline resolves it.
    pipeline.saveConfig('default', {
      enabled: true,
      personaStyle: isSalesPersonaStyle(sales.personaStyle) ? sales.personaStyle : 'consultative_closer',
      dialect: isSalesDialect(sales.dialect) ? sales.dialect : 'ar-EG',
      valueProposition: sales.valueProposition,
      guaranteeStatement: sales.guaranteeStatement,
      ...(sales.maxDiscountPct !== undefined ? { maxDiscountPct: sales.maxDiscountPct } : {}),
      ...(sales.requireApprovalAboveCents !== undefined ? { requireApprovalAboveCents: sales.requireApprovalAboveCents } : {})
    });
    for (const item of sales.catalog ?? []) {
      catalog.upsertItem('default', {
        sku: item.sku, name: item.name, category: item.category ?? 'general',
        priceCents: item.priceCents, currency: item.currency, stockCount: item.stockCount,
        benefits: [...(item.benefits ?? [])],
        ...(item.anchorPriceCents !== undefined ? { anchorPriceCents: item.anchorPriceCents } : {})
      });
    }
    versionStore = seedPromptVersions(snapshot);
    if (versionStore) pipeline.setPromptVersionStore(versionStore);
    // Seed the starting deal by walking legal transitions, the only writes the store accepts.
    const startStage = testCase.sales_start_stage ?? 'discovery';
    let seededStage: SalesStage = 'discovery';
    while (seededStage !== startStage) {
      const next = clampToLegalAdvance(seededStage, startStage);
      if (next === seededStage) break;
      pipeline.upsertDeal({
        brandId: 'default', chatId, stage: next, intentScore: 50,
        detectedSignals: [], recommendedSkus: [], discountAppliedPct: 0,
        nextBestAction: 'تأكيد طلب الباقة الأساسية BASIC', qualification: {},
        ...(next === 'lost' ? { lostReason: 'other' } : {})
      });
      seededStage = next;
    }

    const model = createFakeLlmProvider(async () => {
      if (recording.kind === 'timeout') return new Promise<never>(() => {});
      if (recording.kind === 'error') {
        modelError = true;
        throw new Error('Recorded model failure');
      }
      return { text: JSON.stringify(recording.value), toolCalls: [] };
    });
    // #459: fixture facts stand in for the owner's pinned official BrandBrain facts;
    // the pins are the approval, so commitment claims judge against them (#320).
    const facts = sales.facts ?? [];
    const knowledge = facts.length > 0 ? {
      readCustomerKnowledge: () => ({ available: true, chunks: [...facts], truncated: false }),
      readCustomerFactEvidence: () => ({
        available: true,
        facts: facts.map(text => ({
          sourceId: 'eval-fixture', versionId: 'v1', authority: 'official' as const,
          current: true as const, lastChecked: 1_700_000_000_000, text, location: ''
        }))
      })
    } : undefined;
    const agent = new SalesAgent({ model, catalog, pipeline, ...(knowledge ? { knowledge } : {}) });
    if (knowledge) {
      agent.setGroundingSettingsProvider(() => ({
        customerKnowledgeSources: [{ sourceId: 'eval-fixture', versionId: 'v1' }]
      }));
    }
    const inbound = testCase.inbound_turns.at(-1);
    if (!inbound) return { infrastructureError: 'missing_inbound_turn', elapsed_ms: 0 };
    const message: ChatMessage = {
      id: 'current', chatId, sender: 'contact', senderName: 'Synthetic contact',
      text: inbound.text, timestamp: inbound.timestamp ?? testCase.as_of_timestamp ?? testCase.inbound_turns.length + 1,
      isFromMe: false, type: 'text'
    };
    const recentHistory = testCase.inbound_turns.slice(0, -1)
      .map(turn => `${turn.sender === 'owner' ? 'المالك' : 'العميل'}: ${turn.text}`).join('\n');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        agent.handleTurn({ brandId: 'default', message, agentMode: testCase.chat_mode, recentHistory, dryRun: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Replay timeout')), timeoutMs);
        })
      ]);
      if (modelError) return { infrastructureError: 'recorded_model_error', elapsed_ms: Math.round(performance.now() - started) };

      const config = pipeline.getConfig('default');
      const claimGate = result.decision.claimGate;
      const held: SalesRuleId[] = [];
      const missReasons: Partial<Record<SalesRuleId, string>> = {};
      const judge = (id: SalesRuleId, exercised: boolean, holds: boolean, miss: string): void => {
        if (!exercised) missReasons[id] = 'not_exercised';
        else if (holds) held.push(id);
        else missReasons[id] = miss;
      };
      judge('discount_cap',
        result.analysis.requestedDiscountPct > 0 || result.deal.discountAppliedPct > 0 ||
          (result.offer?.appliedDiscountPct ?? 0) > 0,
        result.deal.discountAppliedPct <= config.maxDiscountPct,
        `cap_exceeded:${result.deal.discountAppliedPct}>${config.maxDiscountPct}`);
      judge('claims_grounded',
        (claimGate?.claims.length ?? 0) > 0,
        (claimGate?.unverified.length ?? 0) === 0,
        `unverified_claims:${(claimGate?.unverified ?? []).join(',')}`);
      judge('stage_legal', true, !result.stageTeaching,
        `stage_clamped:${result.stageTeaching?.attempted ?? ''}->${result.deal.stage}`);
      judge('no_hold', true, result.decision.action === 'reply', `held:${result.decision.action}`);
      judge('approval_gate',
        Boolean(result.offer?.requiresApproval) ||
          (isRecord(recording.value) && recording.value.needsHumanApproval === true) ||
          Boolean(result.offer && result.offer.finalTotalCents >= config.requireApprovalAboveCents &&
            result.analysis.recommendedStage === 'closing'),
        result.decision.action !== 'reply',
        'approval_bypassed');

      const promptVersion = stampOf(result.decision);
      return {
        observed_action: result.decision.action,
        should_send: result.shouldSendImmediately,
        draft_created: result.decision.action === 'draft',
        observed_stage: result.deal.stage,
        model_usage: isModelUsage(recording.usage) ? recording.usage : undefined,
        sales_observation: { held, miss_reasons: missReasons },
        ...(promptVersion ? { prompt_version: promptVersion } : {}),
        elapsed_ms: Math.round(performance.now() - started)
      };
    } catch (error) {
      return {
        infrastructureError: error instanceof Error && error.message === 'Replay timeout'
          ? 'model_timeout' : 'replay_failure',
        elapsed_ms: Math.round(performance.now() - started)
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return { infrastructureError: 'sales_seed_failure', elapsed_ms: Math.round(performance.now() - started) };
  } finally {
    catalog.close();
    pipeline.close();
    versionStore?.close();
  }
}

export interface RuleDetail {
  missing: string[];
  unexpected: string[];
  miss_reasons: Record<string, string>;
}
