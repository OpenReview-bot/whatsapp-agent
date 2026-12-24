import { CalibratedGate } from '../domain/calibrated-gate';
import type { CustomerGroundingStore } from '../domain/knowledge-grounding';
import type { AgentVisibleOrigin } from '../attribution/agent-origin';
import { decodeAssistantSettings, withoutRetiredRuleIntents } from '../domain/assistant-settings';
import {
  assertDesignedVoiceProfilesSavable,
  DesignedVoiceError,
  markDesignedVoiceSamplesErased,
  recordDesignedVoiceUse,
  revokeDesignedVoiceConsent,
  tombstoneDesignedVoice,
  type DesignedVoiceTombstoneOutcome,
} from '../domain/designed-voices';
import type { BookingLanePort } from '../domain/booking-lane';
import type { AutonomousRunBrake } from '../agent/run-brake';
import type { BudgetPolicyStore } from './budget-policy-store';
import type { AiUsageLedger } from './usage-ledger';
import type { MemoryStore } from '../domain/memory-store';
import type {
  DesignedVoiceRecord,
  ModeratorPersona,
  PolicyConfig,
  VoiceProfile,
} from '../domain/types';
import { llmKnownModelIds, type LlmProvider } from './providers/llm-provider';
import { type CustomerTurnState } from '../domain/customer-state';
import type { DualMemoryManager } from '../domain/learning-memory';
import { ContextFoldEngine } from '../domain/context-fold-engine';
import { createLlmFoldSummarizer } from './fold-summarizer';
import {
  routeTurnModel,
  routerModelsFor,
  type RoutingDecision,
  type JevRouteRequest,
} from './model-router';
import { FastDecisionRunner, type FastDecisionRunnerOptions } from './fast-decision/runner';
import type { JepaWorldModel } from './jepa-world-model';
import { DignityGuardian } from './dignity-guardian';
import type { McpClientManager } from '../mcp/client-manager';
import type { ToolRegistry } from '../agent/tools';
import type { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import type { PromptVersionStore, PromptLayer, PromptVersion } from '../prompts/prompt-versions';
import { publishVersion, type PublishResult } from '../prompts/publish';
import { runVersionTest } from '../prompts/version-test';
import {
  migratePromptVersions,
  resolveTurnPrompt,
  serializePersonaPrompt,
} from '../prompts/wiring';
import { ModeratorBookingTurns } from './moderator-booking-turns';
import {
  DEFAULT_MODERATOR_PERSONA,
  DEFAULT_POLICY_CONFIG,
  type ModeratorFlywheelHooks,
  STRICT_PERSONA_LOCK_HIERARCHY,
} from './moderator-agent-support';

/** The moderator's services, persona, policy, designed voices and prompt versions. */
export class ModeratorCore {
  /**
   * #294: this chat's recent customer states, per chat, in order. In memory on purpose for now: the
   * durable column is the open item, and a restart only costs the direction, never a decision already
   * taken. Bounded by appendCustomerState.
   */
  protected readonly customerStates = new Map<string, CustomerTurnState[]>();
  /**
   * #321: the last intent the model classified for this chat, carried into the next turn's rule
   * matching so an intent-conditioned rule can fire into the prompt instead of only holding the
   * reply afterwards. In memory like customerStates: a restart costs one turn of intent matching
   * (the trace records intent_unknown), never a decision already taken. Bounded like the states.
   */
  protected readonly lastIntentByChat = new Map<string, string>();
  protected persona: ModeratorPersona;
  protected policy: PolicyConfig;
  protected dualMemoryManager?: DualMemoryManager;
  protected contextFoldEngine?: ContextFoldEngine;
  protected router: (input: JevRouteRequest) => Promise<RoutingDecision>;
  protected fastDecisions: FastDecisionRunner;
  protected worldModel?: JepaWorldModel;
  protected dignityGuardian: DignityGuardian;
  protected mcpClientManager?: McpClientManager;
  protected bookingLane?: BookingLanePort;
  // Booking lane turns read the agent's persona, policy, lane, clock and store at call time.
  protected readonly bookingTurns: ModeratorBookingTurns = (() => {
    const state = {
      persona: () => this.persona,
      policy: () => this.policy,
      bookingLane: () => this.bookingLane,
      now: () => this.now,
      memoryStore: () => this.memoryStore,
    };
    return new ModeratorBookingTurns({
      get persona() { return state.persona(); },
      get policy() { return state.policy(); },
      get bookingLane() { return state.bookingLane(); },
      get now() { return state.now(); },
      get memoryStore() { return state.memoryStore(); },
    });
  })();
  protected toolRegistry?: ToolRegistry;
  protected knowledge?: CustomerGroundingStore;
  protected intelligenceStore?: ProactiveIntelligenceStore;
  protected runBrake?: AutonomousRunBrake;
  protected budgetPolicies?: BudgetPolicyStore;
  protected usageLedger?: AiUsageLedger;
  /** #459: when present, persona text lives in immutable versions and turns resolve through them. */
  protected promptVersions?: PromptVersionStore;
  protected promptGateContext?: () => { providerConfigured?: boolean; channelConnected?: boolean };
  protected lastPromptDraftId?: string;
  protected flywheel?: ModeratorFlywheelHooks;
  /** #297: shadow-calibrated autopilot threshold, applied raise-only to owner-enabled intents. */
  protected readonly calibratedGate = new CalibratedGate((options) => this.memoryStore.getDraftShadowCalibration(options));
  protected brandId?: string;
  protected attributionOriginForChat?: (chatId: string) => AgentVisibleOrigin | undefined;
  protected now: () => number;
  protected timezone: string;
  protected readonly requirePersonaSetup: boolean;
  protected personaConfigured: boolean;

  constructor(
    protected provider: LlmProvider,
    protected memoryStore: MemoryStore,
    options: {
      persona?: Partial<ModeratorPersona>;
      policy?: Partial<PolicyConfig>;
      dualMemoryManager?: DualMemoryManager;
      contextFoldEngine?: ContextFoldEngine;
      router?: (input: JevRouteRequest) => Promise<RoutingDecision>;
      /** #456: Jev fast-decision lifecycle wiring (store, shadow calls, state overrides). */
      fastDecision?: Omit<FastDecisionRunnerOptions, 'routeModel'>;
      worldModel?: JepaWorldModel;
      dignityGuardian?: DignityGuardian;
      mcpClientManager?: McpClientManager;
      toolRegistry?: ToolRegistry;
      knowledge?: CustomerGroundingStore;
      intelligenceStore?: ProactiveIntelligenceStore;
      runBrake?: AutonomousRunBrake;
      budgetPolicies?: BudgetPolicyStore;
      usageLedger?: AiUsageLedger;
      /** #459: immutable prompt versions; persona edits become drafts, turns pin published versions. */
      promptVersions?: PromptVersionStore;
      /** #459: live publish-gate facts (provider configured, channel connected) for prompt publishes. */
      promptGateContext?: () => { providerConfigured?: boolean; channelConnected?: boolean };
      flywheel?: ModeratorFlywheelHooks;
      brandId?: string;
      /**
       * #463: agent-visible conversation origin (platform + campaign only),
       * present only when the brand opted in via attribution settings. The
       * resolver returns undefined for organic-unknown chats and whenever
       * the opt-in is off; campaign text is rendered as untrusted context.
       */
      attributionOriginForChat?: (chatId: string) => AgentVisibleOrigin | undefined;
      now?: () => number;
      timezone?: string;
      /** WA-AUDIT-09: keep autopilot replies as drafts until the owner has saved the assistant settings once. */
      requirePersonaSetup?: boolean;
    } = {}
  ) {
    const stored = memoryStore.loadAssistantSettings(options.brandId ?? 'default');
    const config = stored === undefined ? undefined : decodeAssistantSettings(withoutRetiredRuleIntents(stored));
    if (stored !== undefined && !config) throw new Error('Invalid persisted assistant settings');
    this.requirePersonaSetup = options.requirePersonaSetup ?? false;
    this.personaConfigured = stored !== undefined;
    this.persona = { ...DEFAULT_MODERATOR_PERSONA, ...options.persona, ...config?.persona };
    // #258: a fresh persona defaults to the active provider's model. The
    // module-level default names Gemini, so without this an
    // OpenAI-compatible install would start life asking its endpoint for a
    // Gemini model. Stored and env-chosen models keep their meaning.
    const envPersonaModel = process.env.LLM_MODEL?.trim() || process.env.GEMINI_MODEL?.trim();
    if (!config?.persona?.model && !options.persona?.model && !envPersonaModel) {
      this.persona.model = provider.models.defaultModel;
    }
    this.policy = { ...DEFAULT_POLICY_CONFIG, ...options.policy, ...config?.policy };
    this.dualMemoryManager = options.dualMemoryManager;
    this.router = options.router ?? ((input) => routeTurnModel(input, routerModelsFor(provider)));
    this.fastDecisions = new FastDecisionRunner({
      ...options.fastDecision,
      store: options.fastDecision?.store ??
        (typeof memoryStore.getFastDecisionStore === 'function' ? memoryStore.getFastDecisionStore() : undefined),
      routeModel: this.router,
    });
    this.worldModel = options.worldModel;
    this.dignityGuardian = options.dignityGuardian ?? new DignityGuardian();
    this.mcpClientManager = options.mcpClientManager;
    this.toolRegistry = options.toolRegistry;
    this.knowledge = options.knowledge;
    this.intelligenceStore = options.intelligenceStore;
    this.runBrake = options.runBrake;
    this.budgetPolicies = options.budgetPolicies;
    this.usageLedger = options.usageLedger;
    this.promptVersions = options.promptVersions;
    this.promptGateContext = options.promptGateContext;
    this.flywheel = options.flywheel;
    this.brandId = options.brandId;
    this.attributionOriginForChat = options.attributionOriginForChat;
    if (this.promptVersions) {
      // #459: current settings become published v1 (idempotent), then the published
      // tenant text is the live persona text from this boot on.
      migratePromptVersions(this.promptVersions, {
        scopeId: this.brandId ?? 'default',
        platformText: STRICT_PERSONA_LOCK_HIERARCHY,
        persona: { systemPrompt: this.persona.systemPrompt, rules: this.persona.rules },
      });
      this.applyPublishedPersonaText();
    }
    this.now = options.now ?? Date.now;
    this.timezone = options.timezone ?? process.env.AGENT_TIMEZONE ?? 'system';
    this.contextFoldEngine = options.contextFoldEngine ?? (
      process.env.CONTEXT_FOLD_ENABLED === 'false' ? undefined :
        new ContextFoldEngine({
          memoryStore,
          summarizer: createLlmFoldSummarizer(provider, () => this.persona.model),
          contextProfiles: provider.models.contextProfiles
        })
    );
  }

  getContextFoldEngine(): ContextFoldEngine | undefined {
    return this.contextFoldEngine;
  }

  /** #456: the Jev fast-decision lifecycle runner (operator cards, breaker state). */
  getFastDecisionRunner(): FastDecisionRunner {
    return this.fastDecisions;
  }

  /** #456: waits for in-flight shadow observations to land (tests, shutdown). */
  async drainFastDecisions(): Promise<void> {
    await this.fastDecisions.drain();
  }

  getDignityGuardian(): DignityGuardian {
    return this.dignityGuardian;
  }

  getDualMemoryManager(): DualMemoryManager | undefined {
    return this.dualMemoryManager;
  }

  setDualMemoryManager(manager: DualMemoryManager): void {
    this.dualMemoryManager = manager;
  }

  setMcpClientManager(manager: McpClientManager): void {
    this.mcpClientManager = manager;
  }

  /** #461: late-bound booking lane; the agenda is built after the moderator. */
  setBookingLane(port: BookingLanePort | undefined): void {
    this.bookingLane = port;
  }

  getPersona(): ModeratorPersona {
    return { ...this.persona, rules:[...this.persona.rules], ...(this.persona.voiceProfiles ? {voiceProfiles:this.persona.voiceProfiles.map(profile=>({...profile}))} : {}), ...(this.persona.businessLocations ? {businessLocations:this.persona.businessLocations.map(source=>({...source, location:{...source.location}}))} : {}), ...(this.persona.shareableContactCards ? {shareableContactCards:this.persona.shareableContactCards.map(source=>({...source, card:{...source.card}}))} : {}) };
  }

  updatePersona(updates: Partial<ModeratorPersona>) {
    this.updateSettings({persona:updates});
  }

  /**
   * #258 slice 10: designed-voice lifecycle mutations. Each write runs
   * the designed-voice save gate (matching consented record; non-active
   * tombstones only on disabled profiles) before persisting.
   */
  findDesignedVoiceProfile(providerVoiceId: string): VoiceProfile | undefined {
    return this.persona.voiceProfiles?.find((profile) => profile.designed?.providerVoiceId === providerVoiceId);
  }

  protected requireDesignedVoiceProfile(providerVoiceId: string): VoiceProfile & { designed: DesignedVoiceRecord } {
    const profile = this.findDesignedVoiceProfile(providerVoiceId);
    if (!profile?.designed) {
      throw new DesignedVoiceError('unowned_voice', `Designed voice '${providerVoiceId}' has no stored designed-voice record in this workspace.`);
    }
    return { ...profile, designed: profile.designed };
  }

  /**
   * Lifecycle writes persist directly (not through the settings-patch
   * decoder): revoking or deleting the only enabled profile must still
   * succeed — selection then falls back to the legacy voice name — while
   * the designed-voice save gate still guards every write.
   */
  protected persistVoiceProfiles(profiles: VoiceProfile[]): void {
    assertDesignedVoiceProfilesSavable(profiles);
    const persona = { ...this.persona, voiceProfiles: profiles };
    this.memoryStore.saveAssistantSettings(this.brandId ?? 'default', { persona, policy: this.policy });
    this.personaConfigured = true;
    this.persona = persona;
  }

  protected replaceVoiceProfile(updated: VoiceProfile): VoiceProfile {
    const profiles = (this.persona.voiceProfiles ?? []).map((profile) => profile.id === updated.id ? updated : profile);
    this.persistVoiceProfiles(profiles);
    return updated;
  }

  /** Consent revocation: tombstone the record and disable the profile. */
  revokeDesignedVoiceConsent(providerVoiceId: string, by: DesignedVoiceRecord['createdBy']): VoiceProfile {
    const profile = this.requireDesignedVoiceProfile(providerVoiceId);
    return this.replaceVoiceProfile({
      ...profile,
      enabled: false,
      designed: revokeDesignedVoiceConsent(profile.designed, by),
    });
  }

  /**
   * Deletion tombstone (or full erasure): the profile is disabled and
   * carries the honest provider outcome; a confirmed erasure removes
   * the profile entirely so no designed-voice data remains locally.
   */
  applyDesignedVoiceTombstone(providerVoiceId: string, outcome: DesignedVoiceTombstoneOutcome): { local: 'tombstoned' | 'erased'; profile?: VoiceProfile } {
    const profile = this.requireDesignedVoiceProfile(providerVoiceId);
    const confirmed = outcome.provider === 'deleted' || outcome.provider === 'already_absent';
    if (outcome.erase && confirmed) {
      const profiles = (this.persona.voiceProfiles ?? []).filter((candidate) => candidate.id !== profile.id);
      this.persistVoiceProfiles(profiles);
      return { local: 'erased' };
    }
    const updated = this.replaceVoiceProfile({
      ...profile,
      enabled: false,
      designed: tombstoneDesignedVoice(profile.designed, outcome),
    });
    return { local: 'tombstoned', profile: updated };
  }

  /** Local rename; the provider-side display name has no update method. */
  renameDesignedVoiceProfile(providerVoiceId: string, name: string): VoiceProfile {
    const profile = this.requireDesignedVoiceProfile(providerVoiceId);
    return this.replaceVoiceProfile({ ...profile, name });
  }

  /** Settings scope (brand id or 'default'); also the voice-sample store owner scope. */
  getSettingsScope(): string {
    return this.brandId ?? 'default';
  }

  /**
   * #258 slice 14: re-clone replacement — the profile keeps its name
   * and settings but now speaks with the re-created provider voice
   * under its fresh record (retention carried by the store re-key).
   */
  replaceDesignedVoiceRecord(previousVoiceId: string, record: DesignedVoiceRecord): VoiceProfile {
    const profile = this.requireDesignedVoiceProfile(previousVoiceId);
    return this.replaceVoiceProfile({ ...profile, voice: record.providerVoiceId, designed: record });
  }

  /**
   * #258 slice 14: retained-sample erasure stamp. The store destroys
   * the ciphertext; the record stops claiming retained samples. The
   * voice itself stays usable.
   */
  markDesignedVoiceSamplesErased(providerVoiceId: string): VoiceProfile {
    const profile = this.requireDesignedVoiceProfile(providerVoiceId);
    if (!profile.designed.clone?.samplesRetained) return profile;
    return this.replaceVoiceProfile({ ...profile, designed: markDesignedVoiceSamplesErased(profile.designed) });
  }

  /** Usage audit: one successful synthesis with this designed voice. */
  recordDesignedVoiceUse(providerVoiceId: string): void {
    const profile = this.findDesignedVoiceProfile(providerVoiceId);
    if (!profile?.designed) return;
    this.replaceVoiceProfile({ ...profile, designed: recordDesignedVoiceUse(profile.designed) });
  }

  /** False only while setup is required and the owner has never saved the assistant settings. */
  isPersonaConfigured(): boolean {
    return !this.requirePersonaSetup || this.personaConfigured;
  }

  getPolicy(): PolicyConfig {
    return { ...this.policy };
  }

  updatePolicy(updates: Partial<PolicyConfig>) {
    this.updateSettings({policy:updates});
  }

  updateSettings(input: unknown): void {
    const updates = decodeAssistantSettings(input);
    if (!updates) throw new TypeError('Invalid assistant settings');
    const persona = {...this.persona,...updates.persona};
    const policy = {...this.policy,...updates.policy};
    if (persona.minTypingDelayMs > persona.maxTypingDelayMs) throw new TypeError('Invalid response delay range');
    // #258: the Settings model must belong to the active provider; a model
    // from another provider's catalog is refused at save time, not at the
    // first customer turn.
    // #258 slice 9: a designed voice saves only with its matching
    // consented ownership record; legacy pre-contract profiles load but
    // cannot re-save the designed voice until the owner attests it.
    if (updates.persona?.voiceProfiles !== undefined) {
      try {
        assertDesignedVoiceProfilesSavable(updates.persona.voiceProfiles);
      } catch (err) {
        throw new TypeError(err instanceof Error ? err.message : 'Invalid designed voice profile', { cause: err });
      }
    }
    if (updates.persona?.model !== undefined) {
      const knownModels = llmKnownModelIds(this.provider.models);
      if (knownModels.length > 0 && !knownModels.includes(persona.model)) {
        throw new TypeError(`Unknown model '${persona.model}' for LLM provider '${this.provider.id}'; choose one of: ${knownModels.join(', ')}`);
      }
    }
    if (this.promptVersions) {
      // #459 shim: persona text edits become drafts. The live text stays the published
      // version until the draft passes the gate and its pointer moves; every other
      // setting (model, delays, policy) still applies at once.
      const nextText = serializePersonaPrompt({ systemPrompt: persona.systemPrompt, rules: persona.rules });
      const liveText = serializePersonaPrompt({ systemPrompt: this.persona.systemPrompt, rules: this.persona.rules });
      if (nextText !== liveText) {
        const versions = this.promptVersions.listVersions(this.brandId ?? 'default', 'tenant');
        const newest = versions[versions.length - 1];
        try {
          const draft = this.promptVersions.createDraft({
            scopeId: this.brandId ?? 'default',
            layer: 'tenant',
            content: nextText,
            ...(newest ? { baseVersionId: newest.id } : {}),
          });
          this.lastPromptDraftId = draft.id;
        } catch (error) {
          // Re-saving the same draft text is not a new draft; point at the existing one.
          if (newest && newest.content === nextText) this.lastPromptDraftId = newest.id;
          else throw error;
        }
      }
      persona.systemPrompt = this.persona.systemPrompt;
      persona.rules = [...this.persona.rules];
    }
    this.memoryStore.saveAssistantSettings(this.brandId ?? 'default',{persona,policy});
    this.personaConfigured = true;
    this.persona = persona;
    this.policy = policy;
  }

  /** #459: the live persona text is whatever the tenant pointer names. */
  protected applyPublishedPersonaText(): void {
    if (!this.promptVersions) return;
    const resolved = resolveTurnPrompt(this.promptVersions, this.brandId ?? 'default', {
      platformText: STRICT_PERSONA_LOCK_HIERARCHY,
    });
    if (resolved.tenant) {
      this.persona = { ...this.persona, systemPrompt: resolved.tenant.systemPrompt, rules: [...resolved.tenant.rules] };
    }
  }

  /** #459: re-read the published tenant text after an external publish/rollback moved the pointer. */
  refreshPromptText(): void {
    if (!this.promptVersions) return;
    this.applyPublishedPersonaText();
    this.memoryStore.saveAssistantSettings(this.brandId ?? 'default', { persona: this.persona, policy: this.policy });
  }

  /** #459: draft/published state of the tenant prompt, for operator surfaces. */
  getPromptDraftState(): { draftVersionId?: string; publishedVersionId?: string; publishedVersion?: number } {
    if (!this.promptVersions) return {};
    const published = this.promptVersions.pointedVersion(this.brandId ?? 'default', 'tenant');
    return {
      ...(this.lastPromptDraftId ? { draftVersionId: this.lastPromptDraftId } : {}),
      ...(published ? { publishedVersionId: published.id, publishedVersion: published.version } : {}),
    };
  }

  /** #459: publish a prompt draft through the gate (version test included), then go live. */
  async publishPromptDraft(versionId: string): Promise<PublishResult> {
    if (!this.promptVersions) throw new Error('Prompt versions are not wired');
    const store = this.promptVersions;
    const result = await publishVersion(store, {
      versionId,
      gate: {
        versionTest: (version) => runVersionTest(store, { versionId: version.id }),
        ...this.promptGateContext?.(),
      },
    });
    if (result.published) {
      this.applyPublishedPersonaText();
      this.memoryStore.saveAssistantSettings(this.brandId ?? 'default', { persona: this.persona, policy: this.policy });
      if (this.lastPromptDraftId === versionId) this.lastPromptDraftId = undefined;
    }
    return result;
  }

  /** #459: roll a prompt layer back to its previous published version; the next turn runs it. */
  rollbackPromptLayer(layer: PromptLayer): PromptVersion {
    if (!this.promptVersions) throw new Error('Prompt versions are not wired');
    const rolled = this.promptVersions.rollbackPointer(this.brandId ?? 'default', layer);
    if (layer === 'tenant') {
      this.applyPublishedPersonaText();
      this.memoryStore.saveAssistantSettings(this.brandId ?? 'default', { persona: this.persona, policy: this.policy });
    }
    return rolled;
  }
}
