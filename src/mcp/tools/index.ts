import type { McpToolDefinition } from '../tool-registry';
import { brandBrainTools } from './brand-brain';
import { broadcastTools } from './broadcasts';
import { chatsExtendedTools } from './chats-extended';
import { contextDbTools } from './context-db';
import { crmExtendedTools } from './crm-extended';
import { crmCustomFieldTools } from './crm-custom-fields';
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
import { messageSearchTools } from './message-search';
import { contactRetrievalTools } from './contact-retrieval';
import { mediaTools } from './media';
import { historyTools } from './history';
import { verificationTools } from './verification';
import { statusPostTools } from './status-posts';
import { agendaTools } from './agenda';
import { integrationTools } from './integrations';
import { accountTools } from './accounts';
import { noticeTools } from './notices';

export const extendedMcpTools: McpToolDefinition[] = [
  ...settingsTools,
  ...chatsExtendedTools,
  ...learningTools,
  ...crmExtendedTools,
  ...crmCustomFieldTools,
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
  ...messageSearchTools,
  ...contactRetrievalTools,
  ...mediaTools,
  ...historyTools,
  ...verificationTools,
  ...statusPostTools,
  ...agendaTools,
  ...integrationTools,
  ...accountTools,
  ...noticeTools,
];

export const extendedMcpToolMap = new Map<string, McpToolDefinition>(
  extendedMcpTools.map((tool) => [tool.name, tool])
);
