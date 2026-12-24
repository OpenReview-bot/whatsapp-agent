import type { CapabilityEngine } from '../agent/capabilities-api';
import { ProactiveIntelligenceStore } from '../agent/proactive-intelligence-store';
import type { ModeratorAgent } from '../ai/moderator-agent';
import type { MemoryStore } from '../domain/memory-store';
import { resolveDataPath } from '../domain/data-dir';
import { FlywheelApplyService } from '../flywheel/apply';
import { FlywheelStore } from '../flywheel/flywheel-store';
import { createLabLessonGate } from '../flywheel/lesson-gate';
import { FlywheelWorker, buildJudgeTurns, resolveOpenHandoffs } from '../flywheel/worker';
import { PromptVersionStore } from '../prompts/prompt-versions';
import { createGeminiJudgeModel } from '../flywheel/gemini-judge-model';
import { resolveFlywheelSettings } from '../flywheel/types';
import type { CatalogEmission, CatalogSource } from '../domain/event-catalog';
import { DualMemoryManager } from '../domain/learning-memory';
import { ReflectionEngine } from '../ai/reflection-engine';
import { RsiLedger } from '../domain/rsi-ledger';
import { JepaWorldModel } from '../ai/jepa-world-model';
import { RsiCycleOrchestrator } from '../ai/rsi-loop';
import type { RuntimeProfileConfig } from '../runtime-profile';
import { ReflectionWorker } from '../agent/reflection-worker';
import { PostgresLearningStore } from '../persistence/postgres/learning-store';
import { resolveLearningMirror } from '../persistence/learning-mirror-config';
import { join } from 'node:path';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import { DATA_DIRECTORIES, dataFilePath } from '../persistence/sqlite/data-files';
import type { FableWhatsAppAgentOptions } from '../startup/agent-options';
import type { LlmProvider } from '../ai/providers/llm-provider';

/** Values wireLearningStack reads from createFableWhatsAppAgent. */
export interface WireLearningStackDeps {
  options: FableWhatsAppAgentOptions;
  dataDir: string;
  memoryStore: MemoryStore;
  runtimeProfile: RuntimeProfileConfig;
  meteredProvider: (agentId: "moderator" | "capabilities" | "reflection" | "flywheel_judge" | "team" | "broadcast") => LlmProvider;
  capabilities: CapabilityEngine;
  emitCatalog: (emission: CatalogEmission, source: CatalogSource) => void;
}

/** Builds the learning stack: the Postgres mirror, dual memory, RSI, the JEPA world model, reflection and the flywheel. */
export async function wireLearningStack(deps: WireLearningStackDeps) {
  const { options, dataDir, memoryStore, runtimeProfile, meteredProvider, capabilities, emitCatalog } = deps;

  // WA-009: the Postgres learning mirror activates only through the explicit resolver.
  // SQLite stays authoritative; a mirror construction failure is degraded, never silent.
  const mirrorResolution = resolveLearningMirror();
  const learningMirror: { enabled: boolean; reason: string; degraded?: string } = {
    enabled: mirrorResolution.mode === 'mirror',
    reason: mirrorResolution.reason
  };
  let postgresLearningStore: PostgresLearningStore | undefined;
  if (mirrorResolution.mode === 'mirror' && mirrorResolution.databaseUrl) {
    try {
      postgresLearningStore = new PostgresLearningStore({ databaseUrl: mirrorResolution.databaseUrl });
    } catch (err: unknown) {
      learningMirror.degraded = err instanceof Error ? err.message : String(err);
      logEvent('warn', 'learning_mirror_degraded', { error: describeErrorDetail(err) });
    }
  }

  const learningBrandId = options.capabilityAutopilotBrandId ?? process.env.AGENT_AUTOPILOT_BRAND_ID ?? 'default';
  const dualMemoryManager = new DualMemoryManager({
    storageDir: dataDir === ':memory:' ? resolveDataPath(DATA_DIRECTORIES.learning.dir) : join(dataDir, DATA_DIRECTORIES.learning.dir),
    persistenceStore: postgresLearningStore,
    sqliteStore: postgresLearningStore ? undefined : memoryStore.getSqliteStore(),
    persistSqlite: !postgresLearningStore,
    brandId: learningBrandId
  });
  await dualMemoryManager.hydrateFromPersistence();

  // #261: JEPA and the RSI loop are lab modules, built only when the profile
  // enables them; the moderator, proactive coordinator and reflection engine
  // already run without them.
  const rsiLedger = runtimeProfile.labJepaWorldModel || runtimeProfile.labRsiLoop
    ? new RsiLedger({ dbPath: dataFilePath('rsiLedger', dataDir) })
    : undefined;
  const proactiveIntelligenceStore = new ProactiveIntelligenceStore({
    dbPath: dataFilePath('proactiveIntelligence', dataDir)
  });
  const jepaWorldModel = runtimeProfile.labJepaWorldModel && rsiLedger
    ? new JepaWorldModel({ initialWeights: rsiLedger.loadWorldWeights(learningBrandId) })
    : undefined;
  const rsiOrchestrator = runtimeProfile.labRsiLoop && jepaWorldModel && rsiLedger
    ? new RsiCycleOrchestrator({ worldModel: jepaWorldModel, memoryManager: dualMemoryManager, ledger: rsiLedger })
    : undefined;

  // WA-023: reflection owns a periodic sweep timer; construct it only when the profile
  // enables the capability so CORE_MINIMAL boots with no reflection timers or workers.
  let reflectionEngine: ReflectionEngine | undefined;
  let reflectionWorker: ReflectionWorker | undefined;
  // #458: live flywheel judge — offline verdicts + proposals on completed
  // turns, riding the reflection sweep. Settings read the owner persona at
  // run time, so the provider is a lazy closure over moderatorAgent below.
  let flywheelStore: FlywheelStore | undefined;
  let flywheelWorker: FlywheelWorker | undefined;
  let flywheelApply: FlywheelApplyService | undefined;
  let flywheelPromptVersions: PromptVersionStore | undefined;
  const moderatorAgentRef: { current?: ModeratorAgent } = {};
  if (runtimeProfile.reflectionEnabled) {
    reflectionEngine = new ReflectionEngine(meteredProvider('reflection'), dualMemoryManager, {
      rsiOrchestrator,
      brandId: learningBrandId
    });
    flywheelStore = new FlywheelStore();
    capabilities.knowledge.setObservationSink((observation) => flywheelStore?.recordRetrievalObservation(observation));
    // #458 slice 2: owner-gated apply. Prompt lessons publish tenant
    // versions through the #570 store; the lab gate replays critical
    // fixtures under the candidate persona before any pointer moves.
    flywheelPromptVersions = new PromptVersionStore();
    flywheelApply = new FlywheelApplyService({
      store: flywheelStore,
      brandId: learningBrandId,
      promptVersions: flywheelPromptVersions,
      workbook: dualMemoryManager,
      knowledge: capabilities.knowledge,
      persona: () => {
        const persona = moderatorAgentRef.current?.getPersona();
        return { systemPrompt: persona?.systemPrompt ?? '', rules: persona?.rules ?? [] };
      },
      gate: createLabLessonGate(),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
    });
    flywheelWorker = new FlywheelWorker({
      store: flywheelStore,
      brandId: learningBrandId,
      settings: () => resolveFlywheelSettings(moderatorAgentRef.current?.getPersona()),
      model: createGeminiJudgeModel(meteredProvider('flywheel_judge')),
      emitCatalog: (emission) => emitCatalog(emission, 'crm'),
      evaluateLessons: () => flywheelApply?.evaluateLessons(),
      // #458 slice 3: handoff outcomes resolve from later chat activity.
      resolveHandoffs: () => {
        if (flywheelStore) {
          resolveOpenHandoffs({
            store: flywheelStore, memoryStore, brandId: learningBrandId,
            emitCatalog: (emission) => emitCatalog(emission, 'crm'),
          });
        }
      },
    });
    reflectionWorker = new ReflectionWorker({
      memoryStore,
      memoryManager: dualMemoryManager,
      reflectionEngine,
      persistenceStore: postgresLearningStore,
      brandId: learningBrandId,
      idleThresholdMs: 15 * 60 * 1000, // 15 mins cold thread threshold
      flywheelRun: async () => {
        await flywheelWorker?.runOnce(buildJudgeTurns({
          memoryStore,
          customers: capabilities.customers,
          brandId: learningBrandId,
          flywheelStore,
        }));
      },
    });
    reflectionWorker.startPeriodicSweep(60_000);
  }
  return { learningBrandId, dualMemoryManager, jepaWorldModel, proactiveIntelligenceStore, flywheelStore, flywheelPromptVersions, moderatorAgentRef, reflectionWorker, reflectionEngine, flywheelWorker, flywheelApply, rsiLedger, rsiOrchestrator, learningMirror };
}
