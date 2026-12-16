import type { McpToolDefinition } from '../tool-registry';
import { agendaTools } from './agenda';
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

export const extendedMcpTools: McpToolDefinition[] = [
  ...agendaTools,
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
];

export const extendedMcpToolMap = new Map<string, McpToolDefinition>(
  extendedMcpTools.map((tool) => [tool.name, tool])
);
