import { decodeAssistantSettings, replyDelayRangeError } from '../../domain/assistant-settings';
import { BAILEYS_ACCOUNT_KEY, OutboundGate, outboundPolicyFromPersona } from '../../domain/outbound-budget';
import { RECYCLE_WINDOW_MS } from '../../transport/mute-signal';
import type { ChatMessage } from '../../domain/types';
import {
  type McpToolDefinition,
  optionalBoolean,
  optionalRecord,
  optionalString,
  requireService,
  requiredString,
} from '../tool-registry';

/** #257: the live gate when the delivery service carries one, else a store-backed view of the same durable state. */
const outboundGateFor = (ctx: Parameters<McpToolDefinition['handler']>[1]): OutboundGate =>
  ctx.getDelivery().outboundGateRef() ?? new OutboundGate({
    store: ctx.memoryStore.getOutboundBudgetStore(),
    policy: () => outboundPolicyFromPersona(ctx.moderatorAgent.getPersona()),
    hasPriorInbound: (chatId) => ctx.memoryStore.getMessages(chatId, 100).some((message) => !message.isFromMe),
  });

export const settingsTools: McpToolDefinition[] = [
  {
    name: 'whatsapp_get_outbound_health',
    description: 'Get the number-health read model for the paired Baileys number: outbound budget remaining per minute/hour/day, warm-up day and effective budgets, pause state, last refusal and held-send count. Meta numbers are governed by Meta messaging tiers, not this budget.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({ outbound: outboundGateFor(ctx).health(BAILEYS_ACCOUNT_KEY) }),
  },
  {
    name: 'whatsapp_pause_outbound',
    description: 'Pause agent-initiated (proactive) sends on the Baileys number. Customer replies keep flowing; held initiated sends resume when outbound is resumed. Returns the updated number health.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const gate = outboundGateFor(ctx);
      gate.pause(BAILEYS_ACCOUNT_KEY, 'manual', 'owner');
      return { outbound: gate.health(BAILEYS_ACCOUNT_KEY) };
    },
  },
  {
    name: 'whatsapp_resume_outbound',
    description: 'Resume agent-initiated sends on the Baileys number after a manual or automatic pause, and dispatch held sends that are due. Returns the updated number health.',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => {
      const gate = outboundGateFor(ctx);
      gate.resume(BAILEYS_ACCOUNT_KEY, 'owner');
      await ctx.getDelivery().dispatchDue();
      return { outbound: gate.health(BAILEYS_ACCOUNT_KEY) };
    },
  },
  {
    name: 'whatsapp_get_persona_settings',
    description: 'Get full AI persona, model, system prompt, rules, voice profiles, typing delays, and autonomy policy settings.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      persona: ctx.moderatorAgent.getPersona(),
      policy: ctx.moderatorAgent.getPolicy(),
    }),
  },
  {
    name: 'whatsapp_update_persona_settings',
    description: 'Update AI persona and autonomy policy settings (name, language, tone, systemPrompt, rules, model, temperature, minConfidence, simulateTypingDelay, minTypingDelayMs, maxTypingDelayMs, replyDelayMinSeconds/replyDelayMaxSeconds: 0-600s owner range for the randomized wait before replying (0/0 disables; distinct from typing simulation), presenceAwareTurnTaking: boolean (hold replies while the customer types, bounded), presenceMode: always_online|online_when_replying, voiceName, voiceProfiles, disclosure {mode: off|first_message|always_signature, text, identityQuestion: answer_honestly|handoff_to_human}, reactions: on|off, acknowledgements: off|reaction_preferred|short_text_preferred, constitution: at most 7 short always-on lines, callAutoReject: boolean (auto-reject incoming calls), callFallbackText: up to 500 chars sent once after a call ends unanswered (empty disables), callFallbackCooldownMinutes: 0-1440 minutes between fallback texts per contact, linkPreviews: boolean (attach SSRF-guarded link previews to outbound text; on unless false), flywheelEnabled: boolean (live flywheel judge over completed turns, read-only proposals), flywheelSamplingRate: 0-1 fraction of turns judged, flywheelMaxJudgeCallsPerRun: 0-1000, flywheelMaxJudgeCallsPerDay: 0-10000, outboundGateEnabled: boolean (account-level outbound budget gate for the Baileys number), outboundPerMinute/outboundPerHour/outboundPerDay: initiated-send budgets per rolling window, outboundWarmupEnabled/outboundWarmupDays (1-90)/outboundWarmupStartPercent (0-100): new-number warm-up ramp, outboundAllowColdOutreach: boolean (false requires prior inbound or opt-in for initiated sends), outboundAutoPauseEnabled: boolean, outboundOptOutSpikeThreshold, outboundDisconnectThreshold, outboundLowReplyMinSample, outboundLowReplyRatePercent (0-100), whatsappVerificationEnabled: boolean (verify numbers are on WhatsApp before first send/broadcast/import; fail-safe, only proven not-on-WhatsApp blocks), whatsappVerificationPositiveTtlDays: 1-365 days a positive verdict stays fresh, whatsappVerificationNegativeTtlDays: 1-90 days a negative verdict stays fresh, policy.defaultAction, policy.minConfidence, policy.rules).',
    readOnly: false,
    annotations: { readOnlyHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        persona: { type: 'object', description: 'Partial ModeratorPersona fields to update' },
        policy: { type: 'object', description: 'Partial PolicyConfig fields to update (defaultAction, minConfidence, rules, version)' },
      },
    },
    handler: async (args, ctx) => {
      const payload: Record<string, unknown> = {};
      if (args.persona !== undefined) payload.persona = optionalRecord(args.persona, 'persona');
      if (args.policy !== undefined) payload.policy = optionalRecord(args.policy, 'policy');
      const updates = decodeAssistantSettings(payload);
      if (!updates) {
        throw new Error('Invalid assistant settings: provide valid persona and/or policy objects');
      }
      if (updates.persona?.consultBeforeReply !== undefined || updates.persona?.knowledgeMode !== undefined ||
          updates.persona?.customerKnowledgeSources !== undefined) {
        throw new Error('Customer knowledge sharing must be set in a verified dashboard owner session');
      }
      const current = ctx.moderatorAgent.getPersona();
      const minDelay = updates.persona?.minTypingDelayMs ?? current.minTypingDelayMs;
      const maxDelay = updates.persona?.maxTypingDelayMs ?? current.maxTypingDelayMs;
      if (minDelay > maxDelay) {
        throw new Error('Minimum response delay exceeds maximum');
      }
      const replyDelayError = replyDelayRangeError(
        updates.persona?.replyDelayMinSeconds ?? current.replyDelayMinSeconds ?? 0,
        updates.persona?.replyDelayMaxSeconds ?? current.replyDelayMaxSeconds ?? 0
      );
      if (replyDelayError) throw new Error(replyDelayError);
      ctx.moderatorAgent.updateSettings(updates);
      return {
        success: true,
        persona: ctx.moderatorAgent.getPersona(),
        policy: ctx.moderatorAgent.getPolicy(),
        // #459: persona text edits land as drafts; publish moves the live text.
        promptDraft: ctx.moderatorAgent.getPromptDraftState(),
      };
    },
  },
  {
    name: 'whatsapp_design_voice_ai',
    description: 'Generate an AI voice design plan (voice prompt, style, and parameters) from a natural-language description.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Natural-language description of desired voice (max 1000 chars)' },
      },
      required: ['description'],
    },
    handler: async (args, ctx) => {
      const planner = requireService(ctx.voiceDesignPlanner, 'AI voice design planner');
      const description = requiredString(args.description, 'description').trim();
      if (!description || description.length > 1000) {
        throw new Error('description must be 1-1000 characters');
      }
      return planner(description);
    },
  },
  {
    name: 'whatsapp_create_designed_voice',
    description: 'Create a custom designed voice profile via the configured voice synthesizer.',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Voice name (1-120 chars)' },
        description: { type: 'string', description: 'Voice design prompt/description (1-1000 chars)' },
        baseVoice: { type: 'string', description: 'Optional base voice identifier' },
      },
      required: ['name', 'description'],
    },
    handler: async (args, ctx) => {
      const synth = requireService(ctx.voiceSynthesizer, 'Voice synthesizer');
      const name = requiredString(args.name, 'name').trim();
      const description = requiredString(args.description, 'description').trim();
      const baseVoice = optionalString(args.baseVoice, 'baseVoice')?.trim();
      if (!name || name.length > 120) throw new Error('name must be 1-120 characters');
      if (!description || description.length > 1000) throw new Error('description must be 1-1000 characters');
      if (baseVoice !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,159}$/.test(baseVoice)) {
        throw new Error('baseVoice has invalid format');
      }
      const voiceId = await synth.createDesignedVoice(name, description, baseVoice);
      return { success: true, voiceId };
    },
  },
  {
    name: 'whatsapp_connect_whatsapp',
    description: 'Initiate WhatsApp pairing or reconnection (QR code or phone pairing code).',
    readOnly: false,
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pairingPhoneNumber: { type: 'string', description: 'Optional phone number in international digits for pairing code' },
        refresh: { type: 'boolean', description: 'Force fresh QR/pairing session' },
      },
    },
    handler: async (args, ctx) => {
      if (ctx.transportMode === 'meta-cloud') {
        throw new Error('Baileys pairing is disabled in Meta Cloud transport mode');
      }
      if (typeof ctx.whatsappClient.start !== 'function') {
        throw new Error('WhatsApp pairing control is not available in this runtime');
      }
      const phone = optionalString(args.pairingPhoneNumber, 'pairingPhoneNumber')?.trim();
      const refresh = optionalBoolean(args.refresh, 'refresh') ?? false;
      void ctx.whatsappClient.start(phone, { refresh });
      return { status: 'initiated', phone, refresh };
    },
  },
  {
    name: 'whatsapp_disconnect_whatsapp',
    description: 'Disconnect the active WhatsApp session and optionally clear saved auth credentials.',
    readOnly: false,
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        clearSession: { type: 'boolean', description: 'Whether to clear saved session credentials (default: false)' },
      },
    },
    handler: async (args, ctx) => {
      if (ctx.transportMode === 'meta-cloud') {
        throw new Error('Baileys disconnect is disabled in Meta Cloud transport mode');
      }
      if (typeof ctx.whatsappClient.disconnect !== 'function') {
        throw new Error('WhatsApp disconnect control is not available in this runtime');
      }
      const clearSession = optionalBoolean(args.clearSession, 'clearSession') ?? false;
      await ctx.whatsappClient.disconnect(clearSession);
      return { status: 'disconnected', clearSession };
    },
  },
  {
    name: 'whatsapp_get_runtime_capabilities',
    description: 'Inspect runtime profile, transport mode, enabled capability matrix, and persisted delivery diagnostics.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, ctx) => ({
      profile: ctx.runtimeProfile ?? 'FULL',
      transportMode: ctx.transportMode ?? 'baileys',
      capabilities: ctx.capabilityMatrix ?? [],
      persistedDelivery: ctx.memoryStore.getSendLedger().getDiagnosticsSummary(),
      // #451: durable transport liveness (mute episode inputs, recycle cap
      // usage, alert state) beside the delivery diagnostics it explains.
      transportHealth: (() => {
        const store = ctx.memoryStore.getTransportHealthStore();
        const snapshot = store.snapshot();
        return {
          ...snapshot,
          recycleAttemptsInWindow: store.recycleAttempts(Date.now() - RECYCLE_WINDOW_MS).length,
        };
      })(),
      processDiagnostics: ctx.diagnostics?.snapshot() ?? null,
    }),
  },
  {
    name: 'whatsapp_simulate_reply',
    description: 'Simulate how the AI moderator would respond to a test message in dry-run mode without sending or saving to live chats.',
    readOnly: true,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Test inbound message text (1-4000 chars)' },
        senderName: { type: 'string', description: 'Optional simulated sender name (max 120 chars)' },
      },
      required: ['text'],
    },
    handler: async (args, ctx) => {
      const text = requiredString(args.text, 'text').trim();
      const senderName = optionalString(args.senderName, 'senderName')?.trim() || 'عميل تجريبي';
      if (!text || text.length > 4000) throw new Error('text must be 1-4000 characters');
      if (senderName.length > 120) throw new Error('senderName must be at most 120 characters');
      const simulatedMsg: ChatMessage = {
        id: crypto.randomUUID(),
        chatId: `sim_${crypto.randomUUID()}@simulator.invalid`,
        sender: 'simulator_user',
        senderName,
        text,
        timestamp: Date.now(),
        isFromMe: false,
        type: 'text',
      };
      const result = await ctx.moderatorAgent.processInboundMessage(simulatedMsg, { dryRun: true });
      return {
        success: true,
        simulatedMessage: simulatedMsg,
        decision: result.decision,
        draftCreated: result.draftCreated,
        shouldSendImmediately: result.shouldSendImmediately,
      };
    },
  },
];
