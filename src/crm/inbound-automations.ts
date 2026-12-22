import type { MemoryStore } from '../domain/memory-store';
import type { AutomationReplyDispatch, AutomationTurnSignal, ContactDossier } from '../domain/types';
import { summarizeAutomationDispatches } from '../agent/automation-standdown';
import {
  validateInteractivePayload, type InteractivePayload, type InteractiveSelection
} from '../domain/interactive-message';
import {
  validatePollPayload, type PollPayload, type PollResults, type PollVoteSelection
} from '../domain/poll-message';
import {
  renderContactSummary, renderLocationSummary, validateContactCardPayload, validateLocationPayload,
  type ContactCardPayload, type LocationPayload,
} from '../domain/location-contact-message';
import { evaluateAutomations, interpolateTemplate, type AutomationMatch } from './automation-engine';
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
  /** #497: sends a validated native poll. */
  sendPoll?: (chatId: string, payload: PollPayload) => Promise<unknown>;
  /** #498: sends a validated location pin through the send ledger. */
  sendLocation?: (chatId: string, payload: LocationPayload) => Promise<unknown>;
  /** #498: sends a validated contact card through the send ledger. */
  sendContact?: (chatId: string, payload: ContactCardPayload) => Promise<unknown>;
}

export interface InboundAutomationExecutionResult {
  matchedRuleIds: string[];
  appliedTags: string[];
  updatedStage?: ContactDossier['stage'];
  /** Replies not proven failed: dispatched, plus unknown-outcome replies that may have arrived. */
  sentReplies: string[];
  /** #418: bodies of interactive prompts sent, in send order. */
  sentInteractiveBodies: string[];
  /** #497: questions of native polls sent, in send order. */
  sentPollQuestions: string[];
  /** #498: summaries of location pins sent, in send order. */
  sentLocationSummaries: string[];
  /** #498: summaries of contact cards sent, in send order. */
  sentContactSummaries: string[];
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

/**
 * #498: contact fields interpolate into the customer-visible strings of a
 * location/contact action, then the result re-validates — an interpolation
 * that breaks the bounds skips the send entirely (same contract as #418).
 * Coordinates and phone numbers never interpolate: they are identity, not copy.
 */
function interpolateLocation(
  payload: LocationPayload,
  dossier: ContactDossier | undefined
): LocationPayload | undefined {
  const fill = (value: string) => interpolateTemplate(value, dossier);
  const validated = validateLocationPayload({
    latitude: payload.latitude,
    longitude: payload.longitude,
    ...(payload.name ? { name: fill(payload.name) } : {}),
    ...(payload.address ? { address: fill(payload.address) } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

function interpolateContact(
  payload: ContactCardPayload,
  dossier: ContactDossier | undefined
): ContactCardPayload | undefined {
  const fill = (value: string) => interpolateTemplate(value, dossier);
  const validated = validateContactCardPayload({
    displayName: fill(payload.displayName),
    ...(payload.firstName ? { firstName: fill(payload.firstName) } : {}),
    ...(payload.lastName ? { lastName: fill(payload.lastName) } : {}),
    ...(payload.organization ? { organization: fill(payload.organization) } : {}),
    ...(payload.title ? { title: fill(payload.title) } : {}),
    phones: payload.phones,
    ...(payload.emails ? { emails: payload.emails } : {}),
    ...(payload.url ? { url: payload.url } : {}),
    ...(payload.address ? { address: payload.address } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

interface ExecuteMatchesParams {
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  chatId: string;
  text: string;
  sendText?: RunInboundAutomationsParams['sendText'];
  sendInteractive?: RunInboundAutomationsParams['sendInteractive'];
  sendPoll?: RunInboundAutomationsParams['sendPoll'];
  sendLocation?: RunInboundAutomationsParams['sendLocation'];
  sendContact?: RunInboundAutomationsParams['sendContact'];
  onStageTransition?: RunInboundAutomationsParams['onStageTransition'];
  selection?: InteractiveSelection;
  pollSelection?: PollVoteSelection;
  pollResults?: PollResults;
}

/**
 * #497: poll placeholders for automation text. Deterministic values only —
 * the tally the store computed, never model text. Unknown placeholders are
 * left untouched by interpolateTemplate's contact pass order (poll first).
 */
function interpolatePollPlaceholders(
  template: string,
  pollSelection: PollVoteSelection | undefined,
  pollResults: PollResults | undefined,
): string {
  if (!pollSelection && !pollResults) return template;
  const winner = pollResults
    ? [...pollResults.options].toSorted((a, b) => b.votes - a.votes || a.index - b.index)[0]
    : undefined;
  const crossedVotes = pollSelection?.crossedThresholds[0]?.votes;
  const selectedVotes = pollSelection?.selectedIndexes[0] !== undefined
    ? pollSelection.tallies.find((tally) => tally.index === pollSelection.selectedIndexes[0])?.votes
    : undefined;
  return template
    .replace(/\{\{\s*poll\.question\s*\}\}/gi, pollResults?.question ?? '')
    .replace(/\{\{\s*poll\.winner\s*\}\}/gi, winner && winner.votes > 0 ? winner.name : '')
    .replace(/\{\{\s*poll\.votes\s*\}\}/gi, String(crossedVotes ?? selectedVotes ?? winner?.votes ?? 0))
    .replace(/\{\{\s*poll\.totalVoters\s*\}\}/gi, String(pollResults?.totalVoters ?? pollSelection?.totalVoters ?? 0))
    .replace(/\{\{\s*poll\.selected\s*\}\}/gi, pollSelection?.selectedOptions.join(', ') ?? '');
}

async function executeAutomationMatches(
  matches: AutomationMatch[],
  params: ExecuteMatchesParams,
): Promise<InboundAutomationExecutionResult> {
  const { crmStore, memoryStore, chatId, text, sendText, selection, sendInteractive, sendPoll, sendLocation, sendContact, pollSelection, pollResults } = params;

  const result: InboundAutomationExecutionResult = {
    matchedRuleIds: [],
    appliedTags: [],
    sentReplies: [],
    sentInteractiveBodies: [],
    sentPollQuestions: [],
    sentLocationSummaries: [],
    sentContactSummaries: [],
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
        const rendered = interpolatePollPlaceholders(interpolateTemplate(action.text, dossier), pollSelection, pollResults);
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
      } else if (action.type === 'send_poll' && sendPoll) {
        const rendered = interpolatePoll(action.poll, dossier);
        if (rendered) {
          await sendPoll(chatId, rendered);
          result.sentPollQuestions.push(rendered.question);
        }
      } else if (action.type === 'send_location' && sendLocation) {
        const rendered = interpolateLocation(action.location, dossier);
        if (rendered) {
          await sendLocation(chatId, rendered);
          result.sentLocationSummaries.push(renderLocationSummary(rendered));
        }
      } else if (action.type === 'send_contact' && sendContact) {
        const rendered = interpolateContact(action.contact, dossier);
        if (rendered) {
          await sendContact(chatId, rendered);
          result.sentContactSummaries.push(renderContactSummary(rendered));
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
      ...(pollSelection?.status === 'applied'
        ? { pollMessageId: pollSelection.pollMessageId, selectedIndexes: pollSelection.selectedIndexes }
        : {}),
    });
  }

  result.automation = summarizeAutomationDispatches(result.dispatches);
  return result;
}

/** #497: contact fields interpolate into the poll question/options, then re-validate. */
function interpolatePoll(
  payload: PollPayload,
  dossier: ContactDossier | undefined
): PollPayload | undefined {
  const fill = (value: string) => interpolateTemplate(value, dossier);
  const validated = validatePollPayload({
    question: fill(payload.question),
    options: payload.options.map(fill),
    selectableCount: payload.selectableCount,
    ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
  });
  return validated.ok ? validated.value : undefined;
}

export async function runInboundAutomations(
  params: RunInboundAutomationsParams,
): Promise<InboundAutomationExecutionResult> {
  const { crmStore, isNewContact, text, selection } = params;
  const rules = crmStore.listAutomations();
  const matches = [
    ...(isNewContact ? evaluateAutomations(rules, { event: 'new_contact' }) : []),
    ...evaluateAutomations(rules, { event: 'inbound_message', text, selection }),
  ];
  return executeAutomationMatches(matches, params);
}

export interface RunPollAutomationsParams {
  crmStore: CrmStore;
  memoryStore: MemoryStore;
  chatId: string;
  event: 'poll_vote' | 'poll_closed';
  pollSelection?: PollVoteSelection;
  pollResults?: PollResults;
  sendText?: RunInboundAutomationsParams['sendText'];
  sendInteractive?: RunInboundAutomationsParams['sendInteractive'];
  sendPoll?: RunInboundAutomationsParams['sendPoll'];
  onStageTransition?: RunInboundAutomationsParams['onStageTransition'];
}

/**
 * #497: deterministic branching on poll outcomes. A vote is not a
 * conversational turn, so poll automations run outside the moderator
 * path: applied votes (and poll closes) evaluate poll triggers and run
 * the same action executor inbound automations use.
 */
export async function runPollAutomations(
  params: RunPollAutomationsParams,
): Promise<InboundAutomationExecutionResult> {
  const rules = params.crmStore.listAutomations();
  const matches = evaluateAutomations(rules, {
    event: params.event,
    pollSelection: params.pollSelection,
    pollResults: params.pollResults,
  });
  return executeAutomationMatches(matches, {
    crmStore: params.crmStore,
    memoryStore: params.memoryStore,
    chatId: params.chatId,
    text: params.pollSelection?.selectedOptions.join(', ') ?? '',
    sendText: params.sendText,
    sendInteractive: params.sendInteractive,
    sendPoll: params.sendPoll,
    onStageTransition: params.onStageTransition,
    pollSelection: params.pollSelection,
    pollResults: params.pollResults,
  });
}
