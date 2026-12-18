import type { MemoryStore } from '../domain/memory-store';
import type { AutomationReplyDispatch, AutomationTurnSignal, ContactDossier } from '../domain/types';
import { summarizeAutomationDispatches } from '../agent/automation-standdown';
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
   * recorded as 'unknown' \u2014 the reply may have reached the customer before failing.
   */
  sendText?: (chatId: string, text: string) => Promise<AutomationReplyDispatch | void>;
}

export interface InboundAutomationExecutionResult {
  matchedRuleIds: string[];
  appliedTags: string[];
  updatedStage?: ContactDossier['stage'];
  /** Replies not proven failed: dispatched, plus unknown-outcome replies that may have arrived. */
  sentReplies: string[];
  dispatches: AutomationReplyDispatch[];
  /** #415: the turn-level signal the moderator stand-down consumes. */
  automation: AutomationTurnSignal;
}

export async function runInboundAutomations(
  params: RunInboundAutomationsParams,
): Promise<InboundAutomationExecutionResult> {
  const { crmStore, memoryStore, chatId, text, isNewContact, sendText } = params;
  const rules = crmStore.listAutomations();
  const matches = [
    ...(isNewContact ? evaluateAutomations(rules, { event: 'new_contact' }) : []),
    ...evaluateAutomations(rules, { event: 'inbound_message', text }),
  ];

  const result: InboundAutomationExecutionResult = {
    matchedRuleIds: [],
    appliedTags: [],
    sentReplies: [],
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
        memoryStore.saveDossier(next);
        dossier = next;
        result.updatedStage = action.stage;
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
      } else if (action.type === 'fire_webhook') {
        void crmStore.dispatchWebhookEvent(action.event, { chatId, ruleId: match.ruleId, text });
      }
    }

    void crmStore.dispatchWebhookEvent('automation.triggered', {
      ruleId: match.ruleId,
      ruleName: match.ruleName,
      chatId,
    });
  }

  result.automation = summarizeAutomationDispatches(result.dispatches);
  return result;
}
