import type { MemoryStore } from '../domain/memory-store';
import type { ContactDossier } from '../domain/types';
import {
  validateInteractivePayload, type InteractivePayload, type InteractiveSelection
} from '../domain/interactive-message';
import { evaluateAutomations, interpolateTemplate } from './automation-engine';
import type { CrmStore } from './crm-store';

export interface RunInboundAutomationsParams {
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  chatId: string;
  text: string;
  isNewContact?: boolean;
  sendText?: (chatId: string, text: string) => Promise<unknown>;
  /** #418: tap resolution for this turn; interactive_selection triggers read it. */
  selection?: InteractiveSelection;
  /** #418: sends a validated interactive prompt (Meta buttons/list or text fallback). */
  sendInteractive?: (chatId: string, payload: InteractivePayload) => Promise<unknown>;
}

export interface InboundAutomationExecutionResult {
  matchedRuleIds: string[];
  appliedTags: string[];
  updatedStage?: ContactDossier['stage'];
  sentReplies: string[];
  /** #418: bodies of interactive prompts sent, in send order. */
  sentInteractiveBodies: string[];
}

/**
 * #418: contact fields interpolate into every customer-visible string of a
 * prompt, then the result re-validates — an interpolation that breaks Meta's
 * caps (a long contact name in a button title) skips the send entirely.
 */
function interpolateInteractive(
  payload: InteractivePayload,
  dossier: ContactDossier | undefined
): InteractivePayload | undefined {
  const fill = (value: string) => interpolateTemplate(value, dossier);
  const candidate = payload.kind === 'buttons'
    ? {
        kind: 'buttons' as const, body: fill(payload.body),
        ...(payload.header ? { header: fill(payload.header) } : {}),
        ...(payload.footer ? { footer: fill(payload.footer) } : {}),
        buttons: payload.buttons.map((button) => ({ id: button.id, title: fill(button.title) }))
      }
    : {
        kind: 'list' as const, body: fill(payload.body),
        ...(payload.header ? { header: fill(payload.header) } : {}),
        ...(payload.footer ? { footer: fill(payload.footer) } : {}),
        buttonLabel: fill(payload.buttonLabel),
        sections: payload.sections.map((section) => ({
          ...(section.title ? { title: fill(section.title) } : {}),
          rows: section.rows.map((row) => ({
            id: row.id, title: fill(row.title),
            ...(row.description ? { description: fill(row.description) } : {})
          }))
        }))
      };
  const validated = validateInteractivePayload(candidate);
  return validated.ok ? validated.value : undefined;
}

export async function runInboundAutomations(
  params: RunInboundAutomationsParams,
): Promise<InboundAutomationExecutionResult> {
  const { crmStore, memoryStore, chatId, text, isNewContact, sendText, selection, sendInteractive } = params;
  const rules = crmStore.listAutomations();
  const matches = [
    ...(isNewContact ? evaluateAutomations(rules, { event: 'new_contact' }) : []),
    ...evaluateAutomations(rules, { event: 'inbound_message', text, selection }),
  ];

  const result: InboundAutomationExecutionResult = {
    matchedRuleIds: [],
    appliedTags: [],
    sentReplies: [],
    sentInteractiveBodies: [],
  };
  if (matches.length === 0) return result;

  let dossier = memoryStore.getDossier(chatId);
  const seenRules = new Set<string>();

  for (const match of matches) {
    if (seenRules.has(match.ruleId)) continue;
    seenRules.add(match.ruleId);
    result.matchedRuleIds.push(match.ruleId);
    crmStore.recordAutomationRun(match.ruleId);

    for (const action of match.actions) {
      if (action.type === 'add_tag') {
        crmStore.addTagToContact(chatId, action.tagName);
        result.appliedTags.push(action.tagName);
      } else if (action.type === 'set_stage') {
        const next: ContactDossier = dossier
          ? { ...dossier, stage: action.stage, updatedAt: Date.now() }
          : {
              chatId,
              name: chatId.split('@')[0] || chatId,
              stage: action.stage,
              facts: [],
              commitments: [],
              updatedAt: Date.now(),
            };
        memoryStore.saveDossier(next);
        dossier = next;
        result.updatedStage = action.stage;
      } else if (action.type === 'set_agent_mode') {
        memoryStore.setChatMode(chatId, action.mode);
      } else if (action.type === 'send_text' && sendText) {
        const rendered = interpolateTemplate(action.text, dossier);
        await sendText(chatId, rendered);
        result.sentReplies.push(rendered);
      } else if (action.type === 'send_quick_reply' && sendText) {
        const qr = crmStore.getQuickReply(action.quickReplyId);
        if (qr) {
          const rendered = interpolateTemplate(qr.contentText, dossier);
          await sendText(chatId, rendered);
          crmStore.incrementQuickReplyUsage(qr.id);
          result.sentReplies.push(rendered);
        }
      } else if (action.type === 'send_interactive' && sendInteractive) {
        const rendered = interpolateInteractive(action.interactive, dossier);
        if (rendered) {
          await sendInteractive(chatId, rendered);
          result.sentInteractiveBodies.push(rendered.body);
        }
      } else if (action.type === 'fire_webhook') {
        void crmStore.dispatchWebhookEvent(action.event, { chatId, ruleId: match.ruleId, text });
      }
    }

    void crmStore.dispatchWebhookEvent('automation.triggered', {
      ruleId: match.ruleId,
      ruleName: match.ruleName,
      chatId,
      ...(selection?.status === 'matched' ? { selectionId: selection.selectedId } : {}),
    });
  }

  return result;
}
