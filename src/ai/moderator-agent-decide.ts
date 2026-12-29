import {
  aggregateTokenUsage,
  type AggregatedTokenUsage,
  type ProviderTokenUsage,
} from './usage-ledger';
import type { AgentDecision, AgentDraft, ChatMessage } from '../domain/types';
import { userTextMessage } from './providers/llm-provider';
import { checkBudget, describeTurnBudget } from './turn-budget';
import { executeWithModelFallback } from './model-fallback';
import { orchestrateModel, toRoutingTrace, withRouterTier } from './model-orchestrator';
import { applyTierPreference } from '../flywheel/router-preferences';
import type { RoutingDecision } from './model-router';
import { incumbentSentimentHandoff } from './fast-decision/tasks';
import type { DiscoveredMcpTool } from '../mcp/client-manager';
import { executeLlmToolLoop } from '../mcp/llm-tool-adapter';
import { formatMcpRetrievalGuidance, resolveMaxInjectedTools, selectTurnMcpToolsAndResources } from '../mcp/tool-retriever';
import { describeError, logEvent } from '../observability/safe-log';
import { isOfficialHarnessTool, type TurnToolResult } from '../domain/commercial-evidence';
import { isModeratorDecision, parseModeratorDecision } from './moderator-decision';
import { auditTemporalAnswer } from './temporal-audit';
import {
  type ModeratorTurnPrompted,
  type ModeratorTurnResult,
  proposedToolReply,
  withPriorReplyGuards,
} from './moderator-agent-support';
import { ModeratorTurnSettle } from './moderator-agent-settle';

/** Turn step 3: model routing, budgets and the model call with its tools. */
export class ModeratorTurnDecide extends ModeratorTurnSettle {
  /** Turn step 3: routes, budgets and runs the model with its tools, then settles the decision. */
  protected async decideTurn(message: ChatMessage, options: { dryRun?: boolean; burstSize?: number }, turn: ModeratorTurnPrompted): Promise<ModeratorTurnResult> {
    const { agentMode, flywheelTurnStartedAt, history, inboundText, prompt, ruleSelection, systemInstruction, temporalEnvelope, turnBudget, turnPrompt, turnRules } = turn;
    let parsedDecision: AgentDecision;

    const allMcpTools = agentMode !== 'human' && this.mcpClientManager
      // #439: external reads the owner classified excluded never reach a customer turn.
      ? this.mcpClientManager.listAvailableTools(this.brandId).filter((t) => t.customerLaneScope !== 'excluded')
      : [];
    const allMcpResources = agentMode !== 'human' && this.mcpClientManager
      ? this.mcpClientManager.listAvailableResources(this.brandId).filter((r) => r.customerLaneScope !== 'excluded')
      : [];
    const chatToolOverrides = agentMode !== 'human' && this.mcpClientManager
      ? this.mcpClientManager.getChatToolOverrides(message.chatId)
      : [];
    const smartSelection = selectTurnMcpToolsAndResources({
      queryText: inboundText,
      allTools: allMcpTools,
      allResources: allMcpResources,
      pinnedToolNames: chatToolOverrides.map((o) => o.namespacedName),
      maxTools: resolveMaxInjectedTools(),
      maxResources: 6,
    });
    const mcpTools = smartSelection.selectedTools;
    // The exact `once` instances this turn saw, so a re-armed copy is never consumed by this turn.
    const onceArmIds = new Map(chatToolOverrides.filter((o) => o.mode === 'once').map((o) => [o.namespacedName, o.armId] as const));
    const forcedToolNames = chatToolOverrides
      .filter((o) => o.mode === 'once' || o.mode === 'always')
      .map((o) => o.namespacedName);
    const mcpGuidance = formatMcpRetrievalGuidance({
      forcedOverrides: chatToolOverrides,
      relevantResources: smartSelection.relevantResources,
    });
    const promptWithMcpGuidance = mcpGuidance ? `${prompt}\n\n${mcpGuidance}` : prompt;
    // #439: this is a customer-triggered turn, so the model only sees reads proven
    // chat-scoped, public-catalog, or approval-gated. Brand-global and unclassified
    // reads are excluded from the customer-lane manifest entirely.
    const harnessTools: DiscoveredMcpTool[] = agentMode !== 'human' && this.toolRegistry
      ? this.toolRegistry.listManifests(this.brandId ?? 'default')
        .filter((t) => t.kind === 'write' || t.customerLane === 'chat_scoped' || t.customerLane === 'public_catalog' || t.customerLane === 'approval')
        .map((t) => {
          const isOfficial = isOfficialHarnessTool(t);
          return {
            namespacedName: t.name,
            serverName: 'harness',
            rawToolName: t.name,
            description: t.description,
            inputSchema: { ...(t.parameters ?? { type: 'OBJECT', properties: {} }) },
            risk: t.kind === 'read' ? 'readOnly' : 'mutating',
            requiresHumanApproval: t.kind === 'write' || t.customerLane === 'approval',
            trust: isOfficial ? 'official' : 'untrusted',
            tier: isOfficial ? 2 : 5,
            customerLaneScope: t.kind === 'read' ? (t.customerLane ?? 'unknown') : undefined
          };
        })
      : [];
    const harnessToolNames = new Set(harnessTools.map((t) => t.namespacedName));
    const externalTools = [...mcpTools, ...harnessTools];
    // #320: what an official tool returned in this turn, and only that, may back a commercial claim.
    const toolTrust = new Map<string, 'official' | 'untrusted'>(
      externalTools.map((tool) => [tool.namespacedName, tool.trust === 'official' ? 'official' : 'untrusted'])
    );
    const turnToolResults: TurnToolResult[] = [];

    // #456: Jev sentiment handoff (add family). Observing shadows the turn; deciding hands
    // a distressed customer to a human. The distress lexicon is the incumbent: a Jev
    // "continue" can never erase an incumbent handoff, a Jev "handoff" can only add one.
    const sentimentSignal = await this.fastDecisions.runSignal('sentiment_handoff', {
      text: inboundText,
      incumbentOutcome: incumbentSentimentHandoff(inboundText) ? 'handoff' : 'continue',
    });
    if (sentimentSignal.effectiveOutcome === 'handoff' &&
        this.fastDecisions.resolution('sentiment_handoff').state === 'deciding') {
      const currentMode = this.memoryStore.getChat(message.chatId)?.agentMode ?? 'autopilot';
      if (!options.dryRun && currentMode !== 'human') {
        this.memoryStore.setChatMode(message.chatId, 'human');
      }
      return {
        decision: {
          action: 'human',
          intent: 'sentiment_handoff',
          reasoning: 'Customer distress signal: handing the conversation to a human (Jev fast-decision sentiment_handoff, deciding)',
          confidence: sentimentSignal.jevConfidence ?? 1,
          simulatedDelayMs: 0
        },
        shouldSendImmediately: false
      };
    }

    // #456: route the turn through the Jev fast-decision lifecycle. The local orchestrator
    // is the incumbent: observing shadows it (turn output unchanged), deciding lets the
    // Jev tier replace the incumbent tier, off never calls Jev.
    const incumbentOrchestration = orchestrateModel({
      message,
      historyLength: history.length,
      personaModel: this.persona.model,
      hasExternalTools: externalTools.length > 0,
    }, this.provider);
    const recentContext = history.slice(-3).map((m) => m.text || m.transcription || '').filter(Boolean);
    const routeRun = await this.fastDecisions.runModelRoute({
      text: inboundText,
      incumbentTier: incumbentOrchestration.tier,
      routerInput: {
        threadContext: recentContext,
        senderName: message.senderName || message.sender
      },
    });
    const jevDecision = routeRun.source === 'jev' ? routeRun.jevDecision : undefined;

    let orchestration = jevDecision
      ? orchestrateModel({
          message,
          historyLength: history.length,
          personaModel: this.persona.model,
          hasExternalTools: externalTools.length > 0,
          jevDecision
        }, this.provider)
      : incumbentOrchestration;

    // #458 slice 3: owner-approved router lessons move the tier only.
    let routerPreferenceApplied = false;
    try {
      const preferences = this.flywheel?.routerPreferences?.();
      if (preferences && (preferences.floor || preferences.ceiling)) {
        const adjusted = applyTierPreference(orchestration.tier, preferences);
        if (adjusted.applied) {
          orchestration = withRouterTier(orchestration, adjusted.tier, this.provider);
          routerPreferenceApplied = true;
        }
      }
    } catch (err: unknown) {
      logEvent('warn', 'flywheel_router_preference_failed', { error: describeError(err) });
    }

    const routing: RoutingDecision =
      jevDecision && !jevDecision.bypassed ? jevDecision : toRoutingTrace(orchestration);

    // #458 slice 3: route accounting — every routed turn leaves a record
    // the flywheel joins to verdicts. Best-effort, never blocks the reply.
    if (!options.dryRun && this.flywheel?.onRouteDecision) {
      try {
        this.flywheel.onRouteDecision({
          brandId: this.brandId ?? 'default',
          inboundMessageId: message.id,
          chatId: message.chatId,
          tier: orchestration.tier,
          role: orchestration.role,
          selectedModel: orchestration.selectedModel,
          source: orchestration.source,
          confidence: orchestration.confidence,
          routerLatencyMs: orchestration.latencyMs,
          turnLatencyMs: Math.max(0, Date.now() - flywheelTurnStartedAt),
          outcome: jevDecision?.bypassed ? 'no_match' : 'matched',
          preferenceApplied: routerPreferenceApplied,
          decidedAt: this.now(),
        });
      } catch (err: unknown) {
        logEvent('warn', 'flywheel_route_record_failed', { error: describeError(err) });
      }
    }

    if (this.runBrake) {
      const admission = this.runBrake.canAdmit(message.id, { now: this.now() });
      if (!admission.allowed) {
        return {
          decision: {
            action: 'human',
            intent: 'run_brake_hold',
            reasoning: `Autonomous run brake is ${admission.state}: ${admission.reason ?? 'held for owner review'}`,
            confidence: 0,
            simulatedDelayMs: 0,
            modelRouting: routing,
          },
          shouldSendImmediately: false,
        };
      }
    }

    let budgetReservationIds: string[] = [];
    if (this.budgetPolicies) {
      const workspaceId = this.brandId ?? 'default';
      const isModelPriced = this.usageLedger ? this.usageLedger.isModelPriced(orchestration.selectedModel) : true;
      // #215: every applicable policy (workspace and account, daily and monthly) is checked against
      // spend inside its own window, so a daily limit resets each day and a monthly one each month.
      const admission = this.budgetPolicies.admit(
        {
          workspaceId,
          accountId: workspaceId,
          agentId: 'moderator',
          spendSince: (since, scope) => this.usageLedger?.getAccountSpendMicroUsd(workspaceId, {
            billedOnly: true, since, ...(scope.scopeType === 'agent' ? { agentId: scope.scopeId } : {}),
          }) ?? 0,
          estimatedCostMicroUsd: 0,
          isModelPriced,
        },
        this.now(),
      );
      if (!admission.allowed) {
        return {
          decision: {
            action: 'human',
            intent: 'budget_hold',
            reasoning: `Budget policy blocked turn: ${admission.reason ?? 'budget_exhausted'}`,
            confidence: 0,
            simulatedDelayMs: 0,
            modelRouting: routing,
          },
          shouldSendImmediately: false,
        };
      }
      budgetReservationIds = admission.reservationIds;
    }

    // #459: provider usage accumulated over this turn's model calls. The
    // turn's ledger entry carries these real counts (null = the provider
    // did not report them); the entry is written once per turn, deduped by
    // its delivery id, on every exit path that spent model calls.
    const turnUsages: Array<ProviderTokenUsage | undefined> = [];
    let turnUsage: AggregatedTokenUsage = aggregateTokenUsage(turnUsages);
    let turnActiveModel = orchestration.selectedModel;
    const recordTurnUsage = () => {
      if (!turnPrompt || options.dryRun) return;
      this.usageLedger?.record({
        accountId: this.brandId ?? 'default',
        agentId: 'moderator',
        provider: this.provider.id,
        model: turnActiveModel,
        promptTokens: turnUsage.promptTokens,
        completionTokens: turnUsage.completionTokens,
        executionDeliveryId: `turn:${message.id}`,
        promptHash: turnPrompt.stamp.hash,
        promptVersionIds: turnPrompt.stamp.layers.map((layer) => layer.versionId),
      }, this.now());
    };

    try {
      const preferredModel = orchestration.selectedModel;
      const fallbackModels = orchestration.fallbackChain;
      const thinking = orchestration.thinkingLevel
        ? { level: orchestration.thinkingLevel }
        : undefined;

      if (externalTools.length > 0 && (this.mcpClientManager || this.toolRegistry)) {
        const registry = this.toolRegistry;
        const mcp = this.mcpClientManager;
        const resolvedBrandId = this.brandId ?? 'default';
        let toolCallSeq = 0;
        const loopResult = await executeLlmToolLoop({
          provider: this.provider,
          mcpManager: {
            callTool: async (namespacedName, args, callerCtx) => {
              if (registry && harnessToolNames.has(namespacedName)) {
                const startedAt = Date.now();
                toolCallSeq += 1;
                try {
                  const result = await registry.run({
                    brandId: callerCtx?.brandId ?? resolvedBrandId,
                    toolName: namespacedName,
                    workflowId: `chat:${message.chatId}:${message.id}`,
                    idempotencyKey: `${message.id}:${toolCallSeq}:${namespacedName}`,
                    input: args,
                    // #439: execution-time scoping backs the manifest filter.
                    customerChatId: message.chatId
                  });
                  const callOk = result.status === 'confirmed';
                  // #320: only what an official tool returned in this turn may back a claim.
                  turnToolResults.push({
                    namespacedName,
                    trust: toolTrust.get(namespacedName) ?? 'untrusted',
                    ok: callOk,
                    content: result.output
                  });
                  return {
                    ok: callOk,
                    content: result.output !== undefined ? JSON.stringify(result.output) : undefined,
                    error: callOk ? undefined : (result.reason ?? `Tool status: ${result.status}`),
                    durationMs: Date.now() - startedAt
                  };
                } catch (err) {
                  // A scoped refusal (or invalid call) returns an error to the model,
                  // never data and never a crashed turn.
                  return {
                    ok: false,
                    content: null,
                    error: describeError(err),
                    durationMs: Date.now() - startedAt
                  };
                }
              }
              if (!mcp) {
                return { ok: false, dispatched: false, content: null, error: `Tool '${namespacedName}' is unavailable`, durationMs: 0 };
              }
              const called = await mcp.callTool(namespacedName, args, callerCtx);
              return called;
            }
          },
          tools: externalTools,
          messages: [userTextMessage(promptWithMcpGuidance)],
          agentMode,
          generateOptions: {
            temperature: this.persona.temperature,
            systemInstruction,
            ...(thinking ? { thinking } : {})
          },
          preferredModel,
          fallbackModels,
          dryRun: options.dryRun,
          brandId: this.brandId,
          customerChatId: message.chatId,
          forcedToolNames,
          discoverableTools: smartSelection.hiddenTools,
          acceptFinalText: isModeratorDecision,
          // A `once` override is used up the moment its tool reaches the server, not when the loop
          // returns, so a later provider failure cannot run the same forced call again next turn.
          onToolDispatched: !options.dryRun && this.mcpClientManager && chatToolOverrides.some((o) => o.mode === 'once')
            ? (name) => this.mcpClientManager?.consumeOnceToolOverrides(message.chatId, [name], onceArmIds)
            : undefined,
        });
        turnUsage = loopResult.usage;
        turnActiveModel = loopResult.activeModel;

        const routingTrace = `[Jev: ${routing.tier} -> ${loopResult.activeModel} (${Math.round(routing.confidence * 100)}%, ${routing.routerLatencyMs}ms)]`;

        if (loopResult.status === 'approval_required' && loopResult.pendingApproval) {
          const pending = loopResult.pendingApproval;
          const draftCreated: AgentDraft = {
            id: `draft_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            chatId: message.chatId,
            incomingMessageId: message.id,
            incomingText: message.text || message.transcription || '',
            proposedReply: proposedToolReply(loopResult.text),
            reasoning: `${routingTrace} External MCP tool '${pending.namespacedName}' requires human approval (${pending.reason}).`,
            confidence: 0.9,
            status: 'pending',
            createdAt: Date.now(),
            modelRouting: routing,
            ...(turnPrompt ? { promptStamp: turnPrompt.stamp } : {}),
            intent: 'external_tool_action',
            gate: { action: 'draft', reason: 'tool_approval_required', features: { toolDraft: true, model: loopResult.activeModel } },
            toolCall: {
              namespacedName: pending.namespacedName,
              serverName: pending.serverName,
              toolName: pending.toolName,
              args: pending.args,
              risk: pending.risk,
              reason: pending.reason
            }
          };
          if (!options.dryRun) this.memoryStore.saveDraft(draftCreated);
          recordTurnUsage();
          return {
            decision: {
              action: 'draft',
              intent: 'external_tool_action',
              replyText: draftCreated.proposedReply,
              reasoning: draftCreated.reasoning,
              confidence: 0.9,
              simulatedDelayMs: 0,
              modelRouting: routing,
              externalToolCalls: loopResult.toolTrace
            },
            draftCreated,
            shouldSendImmediately: false
          };
        }

        if (loopResult.status === 'blocked_human') {
          recordTurnUsage();
          return {
            decision: {
              action: 'human',
              intent: 'external_tool_blocked',
              reasoning: `${routingTrace} External MCP tool execution blocked in human mode.`,
              confidence: 1,
              simulatedDelayMs: 0,
              modelRouting: routing,
              externalToolCalls: loopResult.toolTrace
            },
            shouldSendImmediately: false
          };
        }

        // Completed with or without read-only/autopilot tool calls.
        const toolSummary = loopResult.toolTrace.length > 0
          ? ` Tools: ${loopResult.toolTrace.map((t) => `${t.namespacedName}(${t.decision})`).join(', ')}.`
          : '';
        parsedDecision = this.toAgentDecision(parseModeratorDecision(loopResult.text), {
          inboundText,
          routing,
          trace: `${routingTrace}${toolSummary}`,
          externalToolCalls: loopResult.toolTrace,
          ruleSelection,
          turnRules,
        });
        // #334: the tool loop's answer is held to the same budget. It is not retried here: a second
        // loop could call the tools again, so the overage is recorded for the owner instead.
        if (parsedDecision.replyText) {
          const toolLoopOver = checkBudget(parsedDecision.replyText, turnBudget);
          if (!toolLoopOver.ok) {
            parsedDecision.reasoning = `${parsedDecision.reasoning} [Turn budget: ${toolLoopOver.overWords} words over, ${toolLoopOver.extraQuestions} question(s) over, ${toolLoopOver.emoji} emoji over]`.trim();
          }
        }
      } else {
        const generate = async (text: string) => {
          const res = await executeWithModelFallback(
            fallbackModels,
            (model) => this.provider.generate(
              [userTextMessage(text)],
              {
                model,
                temperature: this.persona.temperature,
                systemInstruction,
                responseMimeType: 'application/json',
                ...(thinking ? { thinking } : {})
              }
            ),
            { preferredModel, provider: this.provider.id, lane: 'interactive' }
          );
          // #459: every successful call's provider usage joins the turn total.
          turnUsages.push(res.result.usage);
          turnUsage = aggregateTokenUsage(turnUsages);
          turnActiveModel = res.activeModel;
          return res;
        };
        let parsed = parseModeratorDecision((await generate(prompt)).result.text);

        // Temporal answer audit gate with at most 1 bounded remediation retry on block
        if (parsed.ok && parsed.value.replyText && parsed.value.action !== 'ignore') {
          const initialAudit = auditTemporalAnswer(parsed.value.replyText, temporalEnvelope);
          if (initialAudit.severity === 'block' && initialAudit.remediation) {
            try {
              const retried = parseModeratorDecision(
                (await generate(`${prompt}\n\n[NOWGUARD AUDIT REMEDIATION]\n${initialAudit.remediation}`)).result.text
              );
              // #292: a group flag on the first answer still holds the reply if the retry drops it.
              if (retried.ok) parsed = withPriorReplyGuards(parsed.value, retried);
            } catch {
              // Keep the first decision if the retry fails; the final audit below fails safe to draft.
            }
          }
        }

        // #334: one shortening retry when the reply spends more than this customer's own style allows.
        // The retry is only used when it comes back inside the budget; otherwise the first answer stands
        // and the overage is recorded, because cutting a reply by code can cut a fact.
        const firstReply = parsed.ok ? parsed.value : undefined;
        const budgetViolation = firstReply?.replyText && firstReply.action !== 'ignore' && firstReply.action !== 'human'
          ? checkBudget(firstReply.replyText, turnBudget)
          : null;
        if (budgetViolation && !budgetViolation.ok) {
          try {
            const overage = [
              budgetViolation.overWords > 0 ? `${budgetViolation.overWords} words over` : '',
              budgetViolation.extraQuestions > 0 ? `${budgetViolation.extraQuestions} question(s) too many` : '',
              budgetViolation.emoji > 0 ? `${budgetViolation.emoji} emoji too many` : '',
              budgetViolation.englishTokens > 0 ? `${budgetViolation.englishTokens} English term(s) the customer never used` : ''
            ].filter(Boolean).join(', ');
            const retried = parseModeratorDecision(
              (await generate(`${prompt}\n\n[TURN BUDGET] ${describeTurnBudget(turnBudget, 'en')} The reply is over: ${overage}. Rewrite the same answer inside the budget.`)).result.text
            );
            if (firstReply && retried.ok && retried.value.replyText && checkBudget(retried.value.replyText, turnBudget).ok) {
              parsed = withPriorReplyGuards(firstReply, retried);
            }
          } catch {
            // Keep the first answer when the retry fails; the overage is recorded on the decision below.
          }
        }

        parsedDecision = this.toAgentDecision(parsed, {
          inboundText,
          routing,
          trace: `[Jev: ${routing.tier} -> ${routing.selectedModel} (${Math.round(routing.confidence * 100)}%, ${routing.routerLatencyMs}ms)]`,
          ruleSelection,
          turnRules,
        });
        if (budgetViolation && !budgetViolation.ok) {
          const stillOver = parsedDecision.replyText ? checkBudget(parsedDecision.replyText, turnBudget) : null;
          if (stillOver && !stillOver.ok) {
            parsedDecision.reasoning = `${parsedDecision.reasoning} [Turn budget: ${stillOver.overWords} words over, ${stillOver.extraQuestions} question(s) over, ${stillOver.emoji} emoji over]`.trim();
          }
        }
      }

      this.runBrake?.recordOutcome({ runId: message.id, at: this.now(), outcome: 'healthy' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.runBrake?.recordOutcome({
        runId: message.id,
        at: this.now(),
        outcome: 'provider_refusal',
        detail: msg,
      });
      parsedDecision = {
        action: 'human',
        intent: 'error_fallback',
        reasoning: `Model generation failed: ${msg}`,
        confidence: 0,
        simulatedDelayMs: 0,
        modelRouting: routing
      };
    } finally {
      for (const reservationId of budgetReservationIds) {
        this.budgetPolicies?.releaseReservation(reservationId, this.now());
      }
    }
    return this.settleTurn(message, options, { ...turn, parsedDecision, turnToolResults, routing, recordTurnUsage });
  }
}
