/**
 * MCP tool definitions for sends: messages, reactions, interactive, polls, location, contacts and live shares. Split out of src/mcp/server.ts for #270:
 * createWhatsAppMcpServer lists the groups in order, so the catalog order is unchanged.
 */

/** runtimeAttached: the server runs attached to the live runtime, so sends need a mutationId. */
export function sendToolDefinitions(runtimeAttached: boolean | undefined) {
  return [
    {
      name: 'whatsapp_send_message',
      description: 'Send a WhatsApp message or reply to a contact as a human moderator with realistic typing delay. Sends carrying text from untrusted reads, or targeting a chat this session has not read, require owner dashboard approval (#581).',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID'
          },
          text: {
            type: 'string',
            description: 'The message text to send'
          },
          replyToMessageId: {
            type: 'string',
            description: 'Optional ID of the message to quote/reply to'
          },
          mutationId: {
            type: 'string',
            description: 'Stable mutation ID for safe retries of this send action'
          }
        },
        required: runtimeAttached ? ['chatId', 'text', 'mutationId'] : ['chatId', 'text']
      }
    },
    {
      name: 'whatsapp_send_reaction',
      description: 'React to a WhatsApp message with an emoji (e.g. 👍, ❤️, 🙏, 😂).',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID'
          },
          messageId: {
            type: 'string',
            description: 'The ID of the message to react to'
          },
          emoji: {
            type: 'string',
            description: 'The single emoji character to react with'
          },
          mutationId: {
            type: 'string',
            description: 'Stable mutation ID for safe retries of this reaction'
          }
        },
        required: ['chatId', 'messageId', 'emoji']
      }
    },
    {
      name: 'whatsapp_send_interactive',
      description: 'Offer tappable reply buttons or a list (Meta Cloud native choices; Baileys sends numbered text the customer can answer by number, title, or id, and legacy Baileys button/template/list taps resolve to the same deterministic selections). Taps return as deterministic interactive_selection intents.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID'
          },
          interactive: {
            type: 'object',
            description: 'Buttons: {kind:"buttons", body, header?, footer?, buttons:[{id, title}]} (1-3 buttons, title ≤20 chars, body ≤1024). List: {kind:"list", body, buttonLabel, sections:[{title?, rows:[{id, title, description?}]}]} (≤10 rows total, row title ≤24). Ids must be unique.',
            properties: {
              kind: { type: 'string', enum: ['buttons', 'list'] },
              body: { type: 'string' },
              header: { type: 'string' },
              footer: { type: 'string' },
              buttons: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { id: { type: 'string' }, title: { type: 'string' } },
                  required: ['id', 'title']
                }
              },
              buttonLabel: { type: 'string' },
              sections: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    rows: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }
                        },
                        required: ['id', 'title']
                      }
                    }
                  },
                  required: ['rows']
                }
              }
            },
            required: ['kind', 'body']
          },
          replyToMessageId: {
            type: 'string',
            description: 'Optional ID of the message to quote/reply to'
          },
          mutationId: {
            type: 'string',
            description: 'Stable mutation ID for safe retries of this send action'
          }
        },
        required: ['chatId', 'interactive']
      }
    },
    {
      name: 'whatsapp_send_poll',
      description: 'Send a native WhatsApp poll (Baileys transport; Meta Cloud has no poll message type). Votes are decrypted and aggregated durably; read them with whatsapp_get_poll_results. Applied votes emit poll.voted and can fire poll_vote automations.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID (direct phone or group @g.us)'
          },
          poll: {
            type: 'object',
            description: 'Poll: {question (≤255 chars), options (2-12 unique strings ≤100 chars), selectableCount? (1..options, default 1), durationMs? (60000..2592000000)}',
            properties: {
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              selectableCount: { type: 'number' },
              durationMs: { type: 'number' }
            },
            required: ['question', 'options']
          },
          replyToMessageId: {
            type: 'string',
            description: 'Optional ID of the message to quote/reply to'
          },
          mutationId: {
            type: 'string',
            description: 'Stable mutation ID for safe retries of this send action'
          }
        },
        required: ['chatId', 'poll']
      }
    },
    {
      name: 'whatsapp_get_poll_results',
      description: 'Read a poll\'s live results: per-option tallies with voters, total voters, lifecycle state (open/closed/expired), and undecryptable/invalid vote counts.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID the poll was sent to'
          },
          pollMessageId: {
            type: 'string',
            description: 'Native message ID of the poll creation message'
          }
        },
        required: ['chatId', 'pollMessageId']
      }
    },
    {
      name: 'whatsapp_close_poll',
      description: 'Close a poll now: the tally freezes, poll.closed fires, and later votes are never counted.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: {
            type: 'string',
            description: 'WhatsApp Chat JID the poll was sent to'
          },
          pollMessageId: {
            type: 'string',
            description: 'Native message ID of the poll creation message'
          }
        },
        required: ['chatId', 'pollMessageId']
      }
    },
    {
      name: 'whatsapp_send_location',
      description: 'Send a native WhatsApp location pin (latitude -90..90, longitude -180..180, optional name/address) through the send ledger. Works on Baileys and Meta Cloud (Meta requires the 24-hour service window).',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          latitude: { type: 'number', description: 'Latitude between -90 and 90' },
          longitude: { type: 'number', description: 'Longitude between -180 and 180' },
          name: { type: 'string', description: 'Optional place name (max 100 chars)' },
          address: { type: 'string', description: 'Optional street address (max 300 chars)' },
          replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
          mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' }
        },
        required: ['chatId', 'latitude', 'longitude']
      }
    },
    {
      name: 'whatsapp_send_contact',
      description: 'Send a native WhatsApp contact card through the send ledger. Only the fields given are exposed on the card; phone numbers are normalized to canonical international form. Works on Baileys and Meta Cloud (Meta requires the 24-hour service window).',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          displayName: { type: 'string', description: 'Formatted name shown on the card (max 100 chars)' },
          firstName: { type: 'string' },
          lastName: { type: 'string' },
          organization: { type: 'string' },
          title: { type: 'string' },
          phones: {
            type: 'array',
            description: '1-5 phone numbers; each {phone, type?} with type CELL, WORK, HOME, MAIN or OTHER',
            items: {
              type: 'object',
              properties: {
                phone: { type: 'string' },
                type: { type: 'string', enum: ['CELL', 'WORK', 'HOME', 'MAIN', 'OTHER'] }
              },
              required: ['phone']
            }
          },
          emails: { type: 'array', items: { type: 'string' }, description: 'Up to 3 email addresses' },
          url: { type: 'string', description: 'Optional https URL without credentials' },
          replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
          mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' }
        },
        required: ['chatId', 'displayName', 'phones']
      }
    },
    {
      name: 'whatsapp_live_location_start',
      description: 'Start an owner live-location share to a chat (Baileys only; Meta has no live surface). Sequenced updates follow via whatsapp_live_location_update; the share settles on stop, window expiry, or client inactivity. One active share per chat — a new start supersedes the old one.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          latitude: { type: 'number', description: 'Latitude between -90 and 90' },
          longitude: { type: 'number', description: 'Longitude between -180 and 180' },
          durationSeconds: { type: 'number', description: 'Sharing window in seconds (60-28800; WhatsApp offers 900, 3600, 28800)' },
          caption: { type: 'string', description: 'Optional caption (max 300 chars)' },
          accuracyInMeters: { type: 'number', description: 'Optional GPS accuracy in metres' },
          speedInMps: { type: 'number', description: 'Optional speed in m/s' },
          clientSequence: { type: 'number', description: 'Optional monotonic client sequence for ordering' },
          mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this start' }
        },
        required: ['chatId', 'latitude', 'longitude', 'durationSeconds']
      }
    },
    {
      name: 'whatsapp_live_location_update',
      description: 'Send one position tick for the active owner live share in a chat. Ticks inside the wire bound (moved <25 m or <60 s since the last send, 5-minute heartbeat) coalesce without a send; out-of-order clientSequence values drop as stale.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          latitude: { type: 'number', description: 'Latitude between -90 and 90' },
          longitude: { type: 'number', description: 'Longitude between -180 and 180' },
          clientSequence: { type: 'number', description: 'Monotonic client sequence; must exceed the last accepted one' },
          accuracyInMeters: { type: 'number', description: 'Optional GPS accuracy in metres' },
          speedInMps: { type: 'number', description: 'Optional speed in m/s' }
        },
        required: ['chatId', 'latitude', 'longitude', 'clientSequence']
      }
    },
    {
      name: 'whatsapp_live_location_stop',
      description: 'Stop the active owner live-location share in a chat: sends the final update and settles the share. Idempotent when no share is active.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' }
        },
        required: ['chatId']
      }
    },
    {
      name: 'whatsapp_list_shareable_sources',
      description: 'List the owner-configured business locations and contact cards that may be shared with customers (ids and labels only; coordinates and phone numbers are never returned).',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    },
    {
      name: 'whatsapp_send_shareable_location',
      description: 'Send an owner-configured business location by source id (from whatsapp_list_shareable_sources) through the send ledger. Coordinates come from settings, never from the caller.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          sourceId: { type: 'string', description: 'Configured location source id' },
          replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
          mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' }
        },
        required: ['chatId', 'sourceId']
      }
    },
    {
      name: 'whatsapp_send_shareable_contact',
      description: 'Send an owner-configured contact card by source id (from whatsapp_list_shareable_sources) through the send ledger. Card fields come from settings, never from the caller.',
      inputSchema: {
        type: 'object',
        properties: {
          chatId: { type: 'string', description: 'WhatsApp Chat JID' },
          sourceId: { type: 'string', description: 'Configured contact card source id' },
          replyToMessageId: { type: 'string', description: 'Optional ID of the message to quote/reply to' },
          mutationId: { type: 'string', description: 'Stable mutation ID for safe retries of this send action' }
        },
        required: ['chatId', 'sourceId']
      }
    }
  ];
}
