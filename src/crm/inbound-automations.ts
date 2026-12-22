import type { MemoryStore } from '../domain/memory-store';
import type { AutomationReplyDispatch, AutomationTurnSignal, ContactDossier } from '../domain/types';
import { summarizeAutomationDispatches } from '../agent/automation-standdown';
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
  /**
   * Dispatch one automation reply. Returning a dispatch records its precise outcome;
   * returning nothing keeps the legacy meaning "the reply was sent". A throw is
   * recorded as 'unknown' — the reply may have reached the customer before failing.
   */
  sendText?: (chatId: string, text: string) => Promise<AutomationReplyDispatch | void>;
  /** #418: tap resolution for this turn; interactive_selection triggers read it. */
  selection?: InteractiveSelection;
  /** #418: sends a validated interactive prompt (Meta buttons/list or text fallback). */
  sendInteractive?: (chatId: string, payload: InteractivePayload) => Promise<unknown>;
  /** #458 slice 3: stage-transition producer for the flywheel. Best-effort. */
  onStageTransition?: (input: { chatId: string; fromStage?: string; toStage: string; source: string; at: number }) => void;
}

export interface InboundAutomationExecutionResult {
  matchedRuleIds: string[];
  appliedTags: string[];
  updatedStage?: ContactDossier['stage'];
  /** Replies not proven failed: dispatched, plus unknown-outcome replies that may have arrived. */
  sentReplies: string[];
  /** #418: bodies of interactive prompts sent, in send order. */
  sentInteractiveBodies: string[];
  dispatches: AutomationReplyDispatch[];
  /** #415: the turn-level signal the moderator stand-down consumes. */
  automation: AutomationTurnSignal;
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
    dispatches: [],
    automation: summarizeAutomationDispatches([]),
  };
  if (matches.length === 0) return result;

  let dossier = memoryStore.getDossier(chatId);
  const seenRules = new Set<string>();

  const dispatchReply = async (ruleId: string, rendered: string): Promise<AutomationReplyDispatch> => {
    if (!sendText) return { ruleId, disposition: 'failed', state: 'no_sender' };
    try {
      const dispatch = await sendText(chatId, rendered);
      return dispatch ? { ...dispatch, ruleId } : { ruleId, disposition: 'dispatched' };
    } catch {
      return { ruleId, disposition: 'unknown', state: 'dispatch_threw' };
    }
  };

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
        const previousStage = dossier?.stage;
        memoryStore.saveDossier(next);
        dossier = next;
        result.updatedStage = action.stage;
        if (previousStage !== action.stage) {
          try {
            params.onStageTransition?.({
              chatId,
              ...(previousStage ? { fromStage: previousStage } : {}),
              toStage: action.stage, source: 'automation', at: Date.now(),
            });
          } catch { /* flywheel recording never blocks automations */ }
        }
      } else if (action.type === 'set_agent_mode') {
        memoryStore.setChatMode(chatId, action.mode);
      } else if (action.type === 'send_text' && sendText) {
        const rendered = interpolateTemplate(action.text, dossier);
        const dispatch = await dispatchReply(match.ruleId, rendered);
        result.dispatches.push(dispatch);
        if (dispatch.disposition !== 'failed') result.sentReplies.push(rendered);
      } else if (action.type === 'send_quick_reply' && sendText) {
        const qr = crmStore.getQuickReply(action.quickReplyId);
        if (qr) {
          const rendered = interpolateTemplate(qr.contentText, dossier);
          const dispatch = await dispatchReply(match.ruleId, rendered);
          result.dispatches.push(dispatch);
          if (dispatch.disposition !== 'failed') {
            crmStore.incrementQuickReplyUsage(qr.id);
            result.sentReplies.push(rendered);
          }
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

  result.automation = summarizeAutomationDispatches(result.dispatches);
  return result;
}
