/**
 * MCP tool definitions for status, inbound recovery, conversation lifecycle, drafts, memory and style, time, CRM,
 * budget and the optional funnel. Split out of src/mcp/server.ts for #270:
 * createWhatsAppMcpServer lists the groups in order, so the catalog order is unchanged.
 */

/** funnelEnabled: a funnel engine is wired, so the scatter-gather tool is listed. */
export function operationsToolDefinitions(funnelEnabled: boolean) {
  return [
    {
      name: 'whatsapp_get_status',
      description: 'Check WhatsApp companion device connection status, authenticated account phone number, and pending moderator drafts.',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    {
      name: 'whatsapp_inbound_archive_status',
      description: 'Inspect inbound durability: raw webhook archive counts (received/accepted/processed/error/dead), replay and drop totals, failed inbound jobs, and recent dead/error rows needing operator action.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Recent problem rows to include (default 10)' }
        }
      }
    },
    {
      name: 'whatsapp_inbound_archive_requeue',
      description: 'Requeue a dead or error inbound archive row for replay. The running agent replay sweep re-drives it through the same parser and dispatch; delivery is idempotent by message id.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Archive row ID from whatsapp_inbound_archive_status' }
        },
        required: ['id']
      }
    },
    {
      name: 'whatsapp_inbound_job_requeue',
      description: 'Requeue a terminally failed inbound job (durable response work for one customer message) with a fresh attempt budget.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Inbound job ID (chatId:messageId) from whatsapp_inbound_archive_status' }
        },
        required: ['id']
      }
    },
    {
      name: 'whatsapp_set_chat_mode',
      description: 'Set the agent operation mode for a specific chat: autopilot (AI replies automatically), copilot (AI prepares drafts for human approval), or human (AI disabled).',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID'
          },
          mode: {
            type: 'string',
            enum: ['autopilot', 'copilot', 'human'],
            description: 'The mode to set for this conversation'
          }
        },
        required: ['chatId', 'mode']
      }
    },
    {
      name: 'whatsapp_set_conversation_status',
      description: 'Set a conversation lifecycle status: open (needs handling), pending (parked, still handled), or resolved (done; a new customer message reopens it). Status is independent of agent mode. A resolved conversation must reopen to open before it can become pending.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          status: { type: 'string', enum: ['open', 'pending', 'resolved'], description: 'The lifecycle status to set' }
        },
        required: ['chatId', 'status']
      }
    },
    {
      name: 'whatsapp_assign_conversation',
      description: 'Assign a conversation to the owner or a roster member (team-coordinator member id). Omit assignee or pass null to unassign.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          assignee: { type: 'string', description: 'owner or a roster member id; omit or null to unassign' }
        },
        required: ['chatId']
      }
    },
    {
      name: 'whatsapp_get_conversation_metrics',
      description: 'Conversation lifecycle metrics: counts by status, unassigned/needs-attention totals, reopens, conversations awaiting a first response, and average/median first-response and first-human-response times.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_get_conversation_lifecycle',
      description: 'Lifecycle state and audit trail (status changes, assignments, reopens, first inbound/response) for one conversation.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          limit: { type: 'number', description: 'Maximum audit events to return (default 50)' }
        },
        required: ['chatId']
      }
    },
    {
      name: 'whatsapp_approve_draft',
      description: 'Approve and send a pending AI moderator draft reply to the contact.',
      inputSchema: {
        type: 'object',
        properties: {
          draftId: {
            type: 'string',
            description: 'The ID of the pending draft to approve'
          },
          editedText: {
            type: 'string',
            description: 'Optional edited reply text if modified before sending'
          }
        },
        required: ['draftId']
      }
    },
    {
      name: 'whatsapp_manage_memory',
      description: 'Manage explicit contact facts, preferences, and long-term memory (save, list, delete by index, or clear). Intercepts and rejects credentials.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'Contact WhatsApp JID'
          },
          action: {
            type: 'string',
            enum: ['save', 'list', 'delete', 'clear'],
            description: 'Memory operation to perform'
          },
          content: {
            type: 'string',
            description: 'Fact or preference text to save (required for save action)'
          },
          index: {
            type: 'number',
            description: '1-based index of the memory to delete (required for delete action)'
          }
        },
        required: ['chatId', 'action']
      }
    },
    {
      name: 'whatsapp_set_chat_style',
      description: 'Configure conversational persona and tone for a specific contact: professional, casual, playful, assertive, or empathetic.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'Contact WhatsApp JID'
          },
          style: {
            type: 'string',
            enum: ['professional', 'casual', 'playful', 'assertive', 'empathetic'],
            description: 'Conversational persona style to set'
          }
        },
        required: ['chatId', 'style']
      }
    },
    {
      name: 'whatsapp_get_current_time',
      description: 'Get the authoritative current system date, time, day of week, and timezone for real-time temporal grounding.',
      inputSchema: {
        type: 'object',
        properties: {
          timezone: {
            type: 'string',
            description: 'Optional IANA timezone (e.g. Africa/Cairo, Asia/Riyadh, UTC). Defaults to system timezone.'
          }
        }
      }
    },
    {
      name: 'whatsapp_check_temporal_freshness',
      description: 'Classify a message or query into STATIC, VERSIONED, VOLATILE, or LIVE freshness class and build a TemporalEnvelope.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'Message or question to classify for temporal freshness'
          },
          timezone: {
            type: 'string',
            description: 'Optional IANA timezone'
          },
          mode: {
            type: 'string',
            enum: ['balanced', 'strict'],
            description: 'Classification strictness mode'
          }
        },
        required: ['prompt']
      }
    },
    {
      name: 'whatsapp_get_crm_overview',
      description: 'Get CRM KPIs: contact counts by stage, tags, quick replies, active automations, API keys, and webhook delivery stats.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_list_quick_replies',
      description: 'List saved quick-reply snippets with shortcuts and usage counts.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_create_quick_reply',
      description: 'Create a reusable quick-reply snippet supporting {{name}}, {{phone}}, and {{stage}} template variables.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short label for the quick reply' },
          contentText: { type: 'string', description: 'Message template text' },
          shortcut: { type: 'string', description: 'Optional slash shortcut (e.g. /pricing)' },
          category: { type: 'string', description: 'Optional category' }
        },
        required: ['title', 'contentText']
      }
    },
    {
      name: 'whatsapp_list_tags',
      description: 'List all CRM contact tags.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_manage_contact_tags',
      description: 'Add or replace CRM tags on a WhatsApp contact.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tag names to assign' },
          mode: { type: 'string', enum: ['add', 'replace'], description: 'Whether to add or replace tags (default add)' }
        },
        required: ['chatId', 'tags']
      }
    },
    {
      name: 'whatsapp_list_automations',
      description: 'List deterministic keyword/event CRM automation rules and their run counts.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_toggle_automation',
      description: 'Enable or disable a CRM automation rule by id.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Automation rule id' },
          enabled: { type: 'boolean', description: 'New enabled state' }
        },
        required: ['id', 'enabled']
      }
    },
    {
      name: 'whatsapp_audit_key_transparency',
      description: 'Audit WhatsApp E2EE Key Transparency log via Cloudflare Plexi (whatsapp.key-transparency.v1).',
      inputSchema: {
        type: 'object',
        properties: {
          allowFallback: { type: 'boolean', description: 'Fall back to verified snapshot if live Plexi is unreachable (default true)' }
        }
      }
    },
    {
      name: 'whatsapp_check_reply_window',
      description: 'Check Meta 24-hour Customer Service Window eligibility for a WhatsApp chat.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp chat JID' }
        },
        required: ['chatId']
      }
    },
    {
      name: 'whatsapp_get_usage_summary',
      description: 'Inspect AI token usage and micro-USD cost ledger summary.',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Optional account/chat ID filter' }
        }
      }
    },
    {
      name: 'whatsapp_get_budget_state',
      description: 'Where each AI budget stands now (#215): every active workspace, account and agent policy with its window, spend inside that window read from the durable usage ledger, reservations in flight, what remains, its status (ok, warning, exhausted, over_limit_warn_only), when it resets, and its open incidents. Read-only.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'whatsapp_query_sql_readonly',
      description: 'Execute a guardrailed, single-statement read-only SELECT query against allowlisted SQLite tables. Exfiltration-capable: after untrusted reads in this session the call requires owner dashboard approval (#581).',
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'Read-only SELECT query' },
          maxRows: { type: 'number', description: 'Maximum rows to return (1-100, default 50)' }
        },
        required: ['sql']
      }
    },
    ...(funnelEnabled ? [{
      name: 'whatsapp_funnel_scatter_gather',
      description: 'Execute concurrent scatter-gather or hedged race dispatch across multiple external APIs/ERPs/CRMs with automatic circuit breaking and telemetry receipt. Exfiltration-capable: after untrusted reads in this session the call requires owner dashboard approval (#581).',
      inputSchema: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            description: 'The registered funnel method (e.g. INVENTORY_DISPATCH, WEBHOOK_FANOUT)'
          },
          payload: {
            type: 'object',
            description: 'Optional JSON payload for POST/PUT requests'
          },
          queryParams: {
            type: 'object',
            description: 'Optional query parameters'
          },
          timeoutMs: {
            type: 'number',
            description: 'Optional maximum timeout in ms'
          }
        },
        required: ['method']
      }
    }] : [])
  ];
}
