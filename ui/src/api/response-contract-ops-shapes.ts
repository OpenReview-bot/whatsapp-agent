import {
  type ContractOutput,
  type ResponseContract,
  array,
  boolean,
  fields,
  nullable,
  number,
  oneOf,
  optional,
  optionalNumber,
  optionalString,
  record,
  string,
  stringRecord,
  strings,
} from './response-contract-primitives';
import { chatMessage } from './response-contract-chat-shapes';

/** Broadcast, status post, brand, calibration and send shapes used by the API response contracts. */

export const broadcastContent = fields({
  kind: oneOf('text', 'image', 'video', 'document', 'voice_note', 'template'), messageGoal: string,
  compositionMode: optional(oneOf('conversation','template')),
  brief: optional(fields({cta:string,tone:string,constraints:string,useBrandKnowledge:boolean})),
  personalization: optional(fields({nameSource:string,historyCount:number,brandSources:number,nameConfidence:optionalNumber,lastSnippet:optionalString})),
  mediaUrl: optionalString, mediaBase64: optionalString, mimeType: optionalString, fileName: optionalString,
  templateName: optionalString, templateLanguage: optionalString,
  templateHeaderMediaType: optional(oneOf('image', 'video', 'document')), templateHeaderMediaUrl: optionalString,
  templateHeaderVariable: optional(fields({ source: oneOf('contact', 'explicit'), field: optionalString, name: optionalString })),
  templateButtons: optional(array(fields({ type: oneOf('url', 'quick_reply'), text: string, urlOrPayload: optionalString }))),
  templateBody: optionalString,
  templateVariables: optional(array(fields({ source: oneOf('contact', 'explicit'), field: optionalString, name: optionalString }))),
  templateVariableValues: optional(stringRecord),
});
export const metaTemplateSummary = fields({
  name: string, language: string,
  status: oneOf('approved', 'pending', 'rejected', 'paused', 'disabled', 'unknown'),
  providerStatus: string, providerId: optionalString, category: optionalString,
  qualityScore: optionalString, rejectedReason: optionalString,
  bodyVariableCount: optionalNumber, headerFormat: optionalString, headerVariableCount: optionalNumber,
  lastSyncedAt: number, missingSince: optionalNumber,
  sendable: boolean, stale: boolean, blockReason: nullable(string),
});
export const metaTemplateSync = nullable(fields({
  lastSyncAt: number, lastSyncComplete: boolean, templateCount: number,
  lastError: optionalString, lastErrorAt: optionalNumber,
}));
export const broadcastStats = fields({
  total: number, draft: number, approved: number, queued: number, sent: number, delivered: number,
  read: number, replied: number, followedUp: number, skipped: number, failed: number, optedOut: number,
});
export const broadcastCampaign = fields({
  id: string, name: string, goal: string, transport: oneOf('auto', 'baileys', 'meta-cloud'),
  approvalMode: oneOf('preview_approve', 'autonomous'),
  status: oneOf('draft', 'approved', 'running', 'paused', 'completed', 'cancelled'),
  richContent: broadcastContent,
  followUp: fields({
    enabled: boolean, delayMinutes: number, maxFollowUps: number,
    triggerOn: oneOf('read_no_reply', 'delivered_no_reply'), messagePrompt: string,
  }),
  createdBy: oneOf('owner', 'agent'), createdAt: number, updatedAt: number, stats: broadcastStats,
});
export const broadcastRecipient = fields({
  id: string, campaignId: string, chatId: string, contactName: string, phoneNumber: optionalString,
  transportUsed: optional(oneOf('baileys', 'meta-cloud')), personalizedText: string, followUpCount: number,
  status: oneOf('draft', 'approved', 'queued', 'sent', 'delivered', 'read', 'replied', 'followed_up', 'skipped', 'failed', 'opted_out'),
  error: optionalString, richContent: optional(broadcastContent), sentAt: optionalNumber, deliveredAt: optionalNumber, readAt: optionalNumber, repliedAt: optionalNumber,
});
export const statusPostStats = fields({
  postId: string, audienceCount: number, delivered: number, viewed: number, viewRate: number,
});
export const statusPost = fields({
  id: string, kind: oneOf('text', 'image', 'video'), text: string,
  mediaUrl: optionalString, backgroundColor: optionalString, font: optionalNumber,
  audienceFilter: record,
  status: oneOf('scheduled', 'posting', 'posted', 'expired', 'cancelled', 'deleted', 'failed', 'uncertain'),
  scheduledAt: number, postedAt: optionalNumber, expiresAt: optionalNumber,
  nativeMessageId: optionalString, audienceCount: optionalNumber, failureReason: optionalString,
  revision: number, createdBy: oneOf('owner', 'agent'), createdAt: number, updatedAt: number,
  stats: statusPostStats,
});
export const statusPostView = fields({
  postId: string, viewerJid: string, deliveredAt: optionalNumber, viewedAt: optionalNumber,
});
export const eligibleBroadcastContact = fields({
  chatId: string, name: string, phoneNumber: optionalString, stage: string, messageCount: number, lastMessageAtMs: optionalNumber, nameSource: optional(oneOf("inferred_from_chat","contact","unknown")), nameConfidence: optionalNumber, lastSnippet: optionalString,
});

export const brandAuthority = oneOf('official', 'working', 'external');
export const brandSourceType = oneOf('faq', 'text', 'csv');
export const brandSource = fields({sourceId:string,type:brandSourceType,locator:string,authority:brandAuthority,versionId:string,lastChecked:number});
export const brandEvidence = fields({sourceId:string,versionId:string,text:string,location:string,authority:brandAuthority,lastChecked:number,score:number});

export const compactionProposal = fields({
  id: string, createdAt: number, originalRules: strings, proposedRules: strings, droppedRules: strings,
});

export const fastDecisionConcordance = fields({ compared: number, agreed: number, rate: nullable(number) });
export const fastDecisionCard = fields({
  id: string,
  family: oneOf('replace', 'add', 'cascade'),
  incumbent: string,
  observeOnly: boolean,
  storedState: nullable(oneOf('off', 'observing', 'deciding')),
  effectiveState: oneOf('off', 'observing', 'deciding'),
  blockers: strings,
  checklist: array(fields({ id: string, label: string, met: boolean, detail: string })),
  concordance: fields({ d7: fastDecisionConcordance, d30: fastDecisionConcordance, replay: fastDecisionConcordance }),
  coverage: fields({ count30d: number, rate30d: number, byReason: record }),
  latency: fields({ avgMs: nullable(number), p95Ms: nullable(number) }),
  costMicroUsd30d: number,
  breaker: fields({ state: oneOf('closed', 'open', 'half_open'), consecutiveFailures: number }),
  lastObservationAt: nullable(number),
});

export const interactiveSendShape = fields({
  success: boolean,
  state: oneOf('queued', 'attempting', 'accepted', 'delivered', 'read', 'uncertain', 'failed', 'superseded'),
  intentId: string,
  message: optional(chatMessage),
  needsReconciliation: boolean,
});

export const sendInteractive: ResponseContract<ContractOutput<typeof interactiveSendShape>> = (
  value,
): value is ContractOutput<typeof interactiveSendShape> => interactiveSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');
export const promptVersionSummary = fields({
  id: string,
  layer: oneOf('platform', 'tenant', 'campaign'),
  version: number,
  contentHash: string,
  createdAt: number,
  publishedAt: optionalNumber,
  baseVersionId: optionalString,
  pointed: boolean,
});

export const calibrationBucket = fields({
  min: number, max: number, decided: number, acceptedAsIs: number,
  acceptedEdited: number, rejected: number,
  acceptanceRate: nullable(number), wilsonLowerBound: number,
});
export const calibrationThresholdError = fields({
  decided: number, errors: number, rate: nullable(number),
});
export const calibrationIntent = fields({
  intent: string, decisions: number, drafted: number, autoSent: number,
  coverage: nullable(number), decided: number, acceptedAsIs: number,
  acceptedEdited: number, rejected: number, expired: number, pending: number,
  acceptanceRate: nullable(number), wilsonLowerBound: number,
  estimatedErrorAtThreshold: calibrationThresholdError,
  calibrationReady: boolean, customerReplyRate: nullable(number),
  buckets: array(calibrationBucket),
});

// #297 slice 1c: the shadow report is evidence only — the contract pins
// `applied` to false so a response claiming otherwise fails closed.
export const falseLiteral: ResponseContract<false> = (value): value is false => value === false;
export const shadowProjection = fields({
  threshold: number, decidedAtOrAbove: number, errorsAtOrAbove: number,
  errorRate: nullable(number), errorUpperBound: number, coverage: nullable(number),
});
export const shadowCandidate = fields({
  threshold: number, sample: number, errors: number,
  errorRate: nullable(number), errorUpperBound: number,
  meetsSample: boolean, meetsTarget: boolean, qualifies: boolean,
});
export const shadowScope = fields({
  intent: nullable(string),
  status: oneOf('candidate_found', 'insufficient_data', 'no_qualifying_threshold'),
  decided: number, acceptedAsIs: number, errors: number, minSample: number,
  candidateThreshold: nullable(number),
  direction: nullable(oneOf('raise', 'lower', 'same')),
  clampedByRaiseOnlyFloor: boolean,
  current: shadowProjection,
  candidate: nullable(shadowProjection),
  deltas: nullable(fields({
    coverageDelta: nullable(number), errorRateDelta: nullable(number), errorUpperBoundDelta: number,
  })),
  frontier: array(shadowCandidate),
});

// #497: native poll results carry voter JIDs for the owner surfaces; the
// message snapshot (chatMessage.poll) stays tally-only.
export const pollOptionTally = fields({ index: number, name: string, votes: number, voters: strings });
export const pollResults = fields({
  pollMessageId: string, chatId: string, question: string, options: array(pollOptionTally),
  selectableCount: number, state: oneOf('open', 'closed', 'expired'), totalVoters: number,
  createdAt: number, expiresAt: optionalNumber, closedAt: optionalNumber,
  undecryptableVotes: number, invalidVotes: number,
});
export const pollSendShape = fields({
  success: boolean,
  state: oneOf('queued', 'attempting', 'accepted', 'delivered', 'read', 'uncertain', 'failed', 'superseded'),
  intentId: string,
  message: optional(chatMessage),
  pollMessageId: optionalString,
  needsReconciliation: boolean,
});
export const sendPoll: ResponseContract<ContractOutput<typeof pollSendShape>> = (
  value,
): value is ContractOutput<typeof pollSendShape> => pollSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');
/** #498: location/contact owner sends answer with the same receipt shape. */
export const sendLocationContact: ResponseContract<ContractOutput<typeof interactiveSendShape>> = sendInteractive;

// #504: owner live-share session views and outcomes.
export const liveShareSession = fields({
  id: string, chatId: string, state: oneOf('active', 'ended'),
  anchorMessageId: optionalString, caption: optionalString,
  durationSeconds: number, startedAt: number, expiresAt: number,
  endedAt: optionalNumber, endReason: optionalString,
  lastSequence: number, lastClientSequence: number,
  latitude: number, longitude: number, lastSentAt: number, lastUpdateAt: number,
});
export const liveShareStart: ResponseContract<{ session: ContractOutput<typeof liveShareSession> }> =
  fields({ session: liveShareSession });
export const liveShareUpdate: ResponseContract<{ outcome: string; session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ outcome: string, session: nullable(liveShareSession) });
export const liveShareStop: ResponseContract<{ outcome: string; session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ outcome: string, session: nullable(liveShareSession) });
export const liveShareStatus: ResponseContract<{ session: ContractOutput<typeof liveShareSession> | null }> =
  fields({ session: nullable(liveShareSession) });

/** #622: share sends answer with the same receipt plus the source id. */
export const shareSendShape = fields({
  success: boolean,
  state: string,
  intentId: string,
  message: optional(chatMessage),
  sourceId: string,
  needsReconciliation: boolean,
});
export const sendShareable: ResponseContract<ContractOutput<typeof shareSendShape>> = (
  value,
): value is ContractOutput<typeof shareSendShape> => shareSendShape(value)
  && value.intentId.trim().length > 0
  && value.success === ['accepted', 'delivered', 'read'].includes(value.state)
  && value.needsReconciliation === (value.state === 'uncertain');

// #961: one group anti-forward owner-review flag (metadata only, never message text).
export const groupAntiForwardFlag = fields({
  id: string, chatId: string, messageId: string, sender: string,
  mode: oneOf('flag', 'sales-guard'),
  reason: oneOf('forwarded_newsletter', 'sales_signals'),
  signals: array(oneOf('price', 'cta', 'urgency', 'contact')),
  newsletterJid: optionalString, newsletterName: optionalString,
  serverMessageId: optionalNumber,
  status: oneOf('open', 'resolved'),
  resolution: optional(oneOf('dismissed', 'exempted_sender', 'exempted_channel')),
  resolvedBy: optionalString, resolvedAt: optionalNumber,
  createdAt: number,
});
