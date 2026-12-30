import type { RuntimeReadMcpHandler } from '../server/runtime-attach';
import type { WhatsAppSocketOptions } from '../transport/whatsapp-socket';
import type { LlmProvider } from '../ai/providers/llm-provider';
import type { MetaCloudApiConfig } from '../transport/meta-cloud-api';
import type { ShadowMetaSetup } from '../agent/team-coordinator/shadow-ingress';
import type { ApiDependencies } from '../server/api';
import type { FollowUpTrigger } from '../agent/follow-ups';
import type { ProactiveEligibility } from '../agent/proactive-scheduler';

/** Options accepted by createFableWhatsAppAgent. */
export interface FableWhatsAppAgentOptions {
  port?: number;
  dataDir?: string;
  autoConnect?: boolean;
  registerRuntimeReadMcp?: (handler: RuntimeReadMcpHandler) => void;
  baileys?: Pick<Extract<WhatsAppSocketOptions,{socketFactory:unknown}>,'socketFactory'|'authStateFactory'|'versionProvider'>;
  capabilityToken?: string;
  dashboardToken?: string;
  metaAttributionBrandId?: string;
  funnelAttributionBrandId?: string;
  ownerAgendaEnabled?: boolean;
  /** #442: bind host pinned alongside loopback/configured hosts. Defaults to HOST env. */
  bindHost?: string;
  capabilityAutopilotBrandId?: string;
  /**
   * #416: how many autopilot replies one conversation may get before a human takes over.
   * 0 (the default) turns the cap off. Global config, not a per-brand column.
   */
  maxAutopilotRepliesPerConversation?: number;
  /** #294: apply the customer-state trajectory floor in the sales turn path. Off by default. */
  salesCustomerStateFloor?: boolean;
  capabilityModel?: LlmProvider;
  transport?: 'baileys' | 'meta-cloud';
  /** #1054: demo mode — status reports demo:true and the cockpit shows a DEMO badge. */
  demoMode?: boolean;
  /** #217: the shared account registry directory; unset keeps today's single-account runtime. */
  accountRegistryDir?: string;
  /** #217: the registered account this process runs as; needs accountRegistryDir. */
  accountId?: string;
  /** WA-023: explicit runtime profile. Defaults to FULL (current behavior). */
  runtimeProfile?: string;
  metaCloud?: { config: MetaCloudApiConfig; fetch?: typeof fetch; now?: () => number };
  plannerEnv?: Readonly<Record<string, string | undefined>>;
  /** Programmatic fixture only. No environment-controlled or production activation. */
  teamCoordinatorShadow?: ShadowMetaSetup;
  /** Explicit trusted host composition. No default project, owner, grant or effect authority is manufactured. */
  teamCoordinatorHost?: Pick<ApiDependencies,'teamCoordinatorDigest'|'teamCoordinatorContext'|'teamCoordinatorMetadata'|'teamCoordinatorRoster'|'teamCoordinatorProjects'|'teamCoordinatorApproval'|'teamCoordinatorApprovalPreview'|'teamCoordinatorMutation'|'teamCoordinatorEnrollment'|'teamCoordinatorGrants'|'teamCoordinatorDraft'|'teamCoordinatorLibraries'>;
  /** Trusted owner/business data source. No proactive sends when absent. */
  proactiveEligibility?: (trigger: FollowUpTrigger, now: number) => Promise<ProactiveEligibility>;
}

/**
 * #416: the owner's reply cap. An explicit option wins; the env var is the deployment knob, and a
 * missing or invalid value means off, which is the shipped default.
 */
export function resolveAutopilotReplyCap(
  options: { maxAutopilotRepliesPerConversation?: number },
  env: Readonly<Record<string, string | undefined>> = process.env
): number {
  const raw = options.maxAutopilotRepliesPerConversation ?? Number(env.AGENT_MAX_AUTOPILOT_REPLIES_PER_CHAT ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(100, Math.floor(raw));
}
