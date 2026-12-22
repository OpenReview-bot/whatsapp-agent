import type { McpToolDefinition } from '../tool-registry';
import { brandBrainTools } from './brand-brain';
import { broadcastTools } from './broadcasts';
import { chatsExtendedTools } from './chats-extended';
import { contextDbTools } from './context-db';
import { crmExtendedTools } from './crm-extended';
import { learningTools } from './learning';
import { salesTools } from './sales';
import { settingsTools } from './settings';
import { teamAndTaskMcpTools } from './team-and-tasks';
import { workspaceAndOpsTools } from './workspace-and-ops';
import { fastDecisionTools } from './fast-decisions';
import { callsTools } from './calls';
import { mediaSendTools } from './media-sends';
import { groupTools } from './groups';
import { claimTools } from './claims';

export const extendedMcpTools: McpToolDefinition[] = [
  ...settingsTools,
  ...chatsExtendedTools,
  ...learningTools,
  ...crmExtendedTools,
  ...broadcastTools,
  ...salesTools,
  ...brandBrainTools,
  ...contextDbTools,
  ...teamAndTaskMcpTools,
  ...workspaceAndOpsTools,
  ...fastDecisionTools,
  ...callsTools,
  ...mediaSendTools,
  ...groupTools,
  ...claimTools,
];

export const extendedMcpToolMap = new Map<string, McpToolDefinition>(
  extendedMcpTools.map((tool) => [tool.name, tool])
);
