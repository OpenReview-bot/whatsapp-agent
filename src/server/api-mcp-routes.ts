/**
 * Owner MCP routes, moved out of api.ts (#270) with no behavior change: the dashboard MCP endpoint
 * and the runtime attach handlers (read-only by default; #200 writes and #201 pairing are opt-in).
 */
import type { Hono } from 'hono';
import type { SendIntentService } from '../domain/send-intent-service';
import { isAppOwnerSession } from './dashboard-auth';
import {
  createMcpHttpHandler,
  registerMcpHttpRoute,
  type McpHttpRouteDeps,
} from '../mcp/http-endpoint';
import { runtimeAttachAllowedTools } from './runtime-attach';
import { registerInboundWebhookRoutes } from './inbound-webhook-routes';
import type { AiUsageLedger } from '../ai/usage-ledger';
import type { AiTrafficRadar } from './ai-traffic-radar';
import type { ApiDependencies } from './api-dependencies';

/** What the MCP routes read from createApiServer. */
export interface ApiMcpRoutesContext {
  /** The send-intent service if one exists yet, without building it. */
  currentDelivery: () => SendIntentService | undefined;
  /** The owner dashboard token; empty when the dashboard runs without one. */
  dashboardToken: string;
  funnelEngine: McpHttpRouteDeps['funnelEngine'];
  /** The workspace data directory. */
  getWorkspaceDataDir: () => string;
  outboundAccount: McpHttpRouteDeps['outboundAccount'];
  trafficRadar: AiTrafficRadar;
  usageLedger: AiUsageLedger;
}

/** Registers the owner MCP endpoint and hands the runtime its attach handlers. */
export function registerApiMcpRoutes(app: Hono, deps: ApiDependencies, context: ApiMcpRoutesContext) {
  const { currentDelivery, dashboardToken, funnelEngine, getWorkspaceDataDir, outboundAccount, trafficRadar, usageLedger } = context;
  const mcpDeps: Omit<McpHttpRouteDeps, 'isAuthorized'> = {
    memoryStore: deps.memoryStore,
    whatsappClient: deps.whatsappClient,
    moderatorAgent: deps.moderatorAgent,
    audioTranscriber: deps.audioTranscriber,
    voiceSynthesizer: deps.voiceSynthesizer,
    voiceSampleStore: deps.voiceSampleStore,
    voiceDonorVerifier: deps.voiceDonorVerifier,
    voiceDesignPlanner: deps.voiceDesignPlanner,
    funnelEngine,
    sendIntents: currentDelivery(),
    groupAdmin: deps.groupAdmin,
    mcpClientManager: deps.mcpClientManager,
    usageLedger,
    budgetWorkspaceId: deps.budgetWorkspaceId,
    trafficRadar,
    dualMemoryManager: deps.dualMemoryManager,
    reflectionWorker: deps.reflectionWorker,
    reflectionEngine: deps.reflectionEngine,
    flywheelStore: deps.flywheel?.store,
    flywheelBrandId: deps.flywheel?.brandId,
    flywheelApply: deps.flywheel?.apply,
    rsiLedger: deps.rsiLedger,
    rsiOrchestrator: deps.rsiOrchestrator,
    jepaWorldModel: deps.jepaWorldModel,
    broadcastOrchestrator: deps.broadcastOrchestrator,
    statusService: deps.statusService,
    ownerAgenda: deps.ownerAgenda,
    ceoSettings: deps.ceoSettings,
    capabilities: deps.capabilities,
    diagnostics: deps.diagnostics,
    mediaRetrieval: deps.mediaRetrieval,
    outboundAccount,
    accountRegistry: deps.accountRegistry,
    accountId: deps.accountId,
    sse: deps.sse,
    historyBackfill: deps.historyBackfill,
    transportMode: deps.transportMode,
    contactDirectory: deps.contactDirectory,
    brandId: deps.brandId,
    labelSync: deps.labelSync,
    runtimeProfile: deps.runtimeProfile,
    capabilityMatrix: deps.capabilityMatrix,
    dataDir: getWorkspaceDataDir(),
  };
  registerMcpHttpRoute(app, { ...mcpDeps, isAuthorized: (c) => !dashboardToken.trim() || isAppOwnerSession(app, c) });
  registerInboundWebhookRoutes(app, deps, {
    isVerifiedDashboardOwner: (c) => !dashboardToken.trim() || isAppOwnerSession(app, c),
  });
  // The attach credential grants only core owner reads. Existing read-only annotations
  // also cover model calls, arbitrary SQL and administrative data; they are not grants.
  // #200: an owner who opted into writes gets the two delivery tools as well; everything else stays read-only.
  // #201: an owner who opted into pairing gets the two pairing tools instead; never sends or approvals.
  const attachHandler = (write: boolean, pair: boolean) => createMcpHttpHandler({
    ...mcpDeps,
    readOnly: !write && !pair,
    runtimeAttached: true,
    allowedTools: runtimeAttachAllowedTools(write, pair),
  });
  const attachReadHandler = attachHandler(false, false);
  const attachWriteHandler = attachHandler(true, false);
  const attachPairHandler = attachHandler(false, true);
  deps.registerRuntimeReadMcp?.((request, write, pair) =>
    (pair ? attachPairHandler : write ? attachWriteHandler : attachReadHandler)(request));
}
