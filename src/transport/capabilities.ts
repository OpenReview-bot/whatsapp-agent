/**
 * WA-024: explicit transport capability contract. Each transport declares the
 * features it genuinely supports; unsupported features must be surfaced to
 * operators and UI, never silently claimed or faked.
 */
export type TransportFeature =
  | 'text'
  | 'rich-media'
  | 'receipts'
  | 'templates'
  | 'reactions'
  | 'voice-notes'
  | 'inbound-media'
  | 'lazy-media-retrieval'
  | 'group-messaging'
  | 'group-admin'
  | 'interactive'
  | 'location'
  | 'live-location'
  | 'contact-cards'
  | 'call-handling'
  | 'message-edit-awareness'
  | 'history-backfill'
  | 'outbound-budget'
  | 'whatsapp-verification'
  | 'status-posting'
  | 'polls'
  | 'labels'
  | 'flows'
  | 'billed-analytics';

export interface TransportFeatureRow {
  feature: TransportFeature;
  supported: boolean;
  reason: string;
}

const BAILEYS_FEATURES: TransportFeatureRow[] = [
  { feature: 'text', supported: true, reason: 'Baileys text send/receive' },
  { feature: 'rich-media', supported: true, reason: 'Baileys image, video, and document send' },
  { feature: 'receipts', supported: true, reason: 'Baileys receipt events' },
  { feature: 'templates', supported: false, reason: 'template sending is a Meta Cloud feature' },
  { feature: 'reactions', supported: true, reason: 'Baileys reaction messages' },
  { feature: 'voice-notes', supported: true, reason: 'Baileys voice-note upload pipeline with real Ogg duration and waveform on the wire' },
  { feature: 'inbound-media', supported: true, reason: 'Baileys parses and downloads media messages' },
  { feature: 'lazy-media-retrieval', supported: true, reason: 'durable descriptors re-download on demand while WhatsApp serves the media (re-upload requested when expired); afterwards an honest expired state' },
  { feature: 'group-messaging', supported: true, reason: 'Baileys group addressing' },
  { feature: 'group-admin', supported: true, reason: 'Baileys group metadata, invite lifecycle, participant and settings management, the join-request approval queue, and owner-configured join auto-policies (groupMetadata, groupCreate, groupParticipantsUpdate, groupSettingUpdate, groupLeave, groupRequestParticipantsList, groupRequestParticipantsUpdate)' },
  { feature: 'interactive', supported: false, reason: 'Native owner reply prompts require Meta Cloud; Baileys sends numbered text' },
  { feature: 'location', supported: true, reason: 'Baileys native location messages (static pin)' },
  { feature: 'live-location', supported: true, reason: 'Baileys liveLocationMessage send/receive with sequenced updates' },
  { feature: 'contact-cards', supported: true, reason: 'Baileys native contact messages with a vCard built from owner-selected fields' },
  { feature: 'call-handling', supported: true, reason: 'Baileys call events with rejectCall for auto-reject and the call log' },
  { feature: 'message-edit-awareness', supported: true, reason: 'Baileys MESSAGE_EDIT and REVOKE protocol events correct stored history and replan replies' },
  { feature: 'history-backfill', supported: true, reason: 'Baileys fetchMessageHistory anchored at the oldest stored message, with a per-chat coverage watermark' },
  { feature: 'outbound-budget', supported: true, reason: 'Per-number initiated-send budgets with warm-up, eligibility and auto-pause guard the Baileys number against ban risk' },
  { feature: 'whatsapp-verification', supported: true, reason: 'Baileys onWhatsApp registration check with positive/negative TTL cache before first send' },
  { feature: 'status-posting', supported: true, reason: 'Baileys status@broadcast posts with a statusJidList audience and per-viewer receipts' },
  { feature: 'polls', supported: true, reason: 'Baileys native polls with decrypted vote aggregation' },
  { feature: 'labels', supported: true, reason: 'Baileys label app-state sync (labels.edit/labels.association) with addLabel/addChatLabel writers; CRM tags sync two-way' },
  { feature: 'flows', supported: false, reason: 'WhatsApp Flows require Meta Cloud API; Baileys does not support native Flows' },
  { feature: 'billed-analytics', supported: false, reason: 'billed pricing, template and messaging analytics are a Meta Cloud API feature' }
];

const META_CLOUD_FEATURES: TransportFeatureRow[] = [
  { feature: 'text', supported: true, reason: 'Cloud API text messages' },
  { feature: 'rich-media', supported: true, reason: 'Cloud API media messages and rich template headers' },
  { feature: 'receipts', supported: true, reason: 'Cloud API sent/delivered/read webhooks' },
  { feature: 'templates', supported: true, reason: 'approved Cloud API template messages' },
  { feature: 'reactions', supported: true, reason: 'Meta reaction messages inside the 24-hour service window' },
  { feature: 'voice-notes', supported: true, reason: 'synthesized OGG/Opus uploaded to the Meta media endpoint and sent by media ID; Meta audio messages carry no PTT waveform/seconds on the wire, so fidelity metadata is recorded locally only' },
  { feature: 'inbound-media', supported: true, reason: 'voice notes are downloaded by media ID and transcribed; image, video and document arrive with their caption, as on Baileys' },
  { feature: 'lazy-media-retrieval', supported: true, reason: 'durable descriptors retrieve by Meta media ID on demand within Meta media retention; afterwards an honest expired state' },
  { feature: 'group-messaging', supported: false, reason: 'Meta transport addresses verified direct phone numbers only' },
  { feature: 'group-admin', supported: false, reason: 'Meta transport addresses verified direct phone numbers only; the Cloud API has no group administration' },
  { feature: 'interactive', supported: true, reason: 'Owner reply buttons and lists for bound direct chats in the 24-hour service window' },
  { feature: 'location', supported: true, reason: 'Cloud API location messages inside the 24-hour service window' },
  { feature: 'live-location', supported: false, reason: 'Meta Cloud API has no live-location send or webhook surface' },
  { feature: 'contact-cards', supported: true, reason: 'Cloud API contacts messages inside the 24-hour service window, owner-selected fields only' },
  { feature: 'call-handling', supported: false, reason: 'Meta Cloud integration receives no inbound voice-call webhook and has no call reject control' },
  { feature: 'message-edit-awareness', supported: false, reason: 'Meta Cloud API delivers no edit or delete webhooks for customer messages, so corrections cannot be observed' },
  { feature: 'history-backfill', supported: false, reason: 'Meta Cloud API has no history backfill endpoint; messages from before pairing cannot be fetched' },
  { feature: 'outbound-budget', supported: false, reason: 'Meta messaging tiers govern Meta numbers; the Baileys outbound budget records Meta sends but never gates them' },
  { feature: 'whatsapp-verification', supported: false, reason: 'Cloud API validates recipients server-side at send time and offers no pre-send registration lookup; no verdict is faked' },
  { feature: 'status-posting', supported: false, reason: 'the Meta Cloud API has no Status endpoint; WhatsApp Status posting is Baileys-only' },
  { feature: 'polls', supported: false, reason: 'Meta Cloud API has no poll message type; native polls require the Baileys transport' },
  { feature: 'labels', supported: false, reason: 'Meta Cloud API exposes no WhatsApp label endpoints; CRM tags stay local to the CRM' },
  { feature: 'flows', supported: true, reason: 'Meta native Flows sync, SendLedger send (flag-gated, published & validated only) and nfm_reply ingestion' },
  { feature: 'billed-analytics', supported: true, reason: 'read-only Meta Cloud Graph analytics (pricing_analytics, template_analytics, messaging analytics)' }
];

export type TransportKind = 'baileys' | 'meta-cloud';

export function transportCapabilities(mode: TransportKind): TransportFeatureRow[] {
  return (mode === 'meta-cloud' ? META_CLOUD_FEATURES : BAILEYS_FEATURES).map((row) => Object.assign({}, row));
}

export function supportsFeature(rows: TransportFeatureRow[], feature: TransportFeature): boolean {
  return rows.find((row) => row.feature === feature)?.supported === true;
}
