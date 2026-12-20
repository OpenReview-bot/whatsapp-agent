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
  | 'group-messaging'
  | 'interactive'
  | 'location'
  | 'live-location'
  | 'contact-cards'
  | 'call-handling'
  | 'message-edit-awareness';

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
  { feature: 'group-messaging', supported: true, reason: 'Baileys group addressing' },
  { feature: 'interactive', supported: false, reason: 'Native owner reply prompts require Meta Cloud; Baileys sends numbered text' },
  { feature: 'location', supported: true, reason: 'Baileys native location messages (static pin)' },
  { feature: 'live-location', supported: true, reason: 'Baileys liveLocationMessage send/receive with sequenced updates' },
  { feature: 'contact-cards', supported: true, reason: 'Baileys native contact messages with a vCard built from owner-selected fields' },
  { feature: 'call-handling', supported: true, reason: 'Baileys call events with rejectCall for auto-reject and the call log' },
  { feature: 'message-edit-awareness', supported: true, reason: 'Baileys MESSAGE_EDIT and REVOKE protocol events correct stored history and replan replies' }
];

const META_CLOUD_FEATURES: TransportFeatureRow[] = [
  { feature: 'text', supported: true, reason: 'Cloud API text messages' },
  { feature: 'rich-media', supported: true, reason: 'Cloud API media messages and rich template headers' },
  { feature: 'receipts', supported: true, reason: 'Cloud API sent/delivered/read webhooks' },
  { feature: 'templates', supported: true, reason: 'approved Cloud API template messages' },
  { feature: 'reactions', supported: true, reason: 'Meta reaction messages inside the 24-hour service window' },
  { feature: 'voice-notes', supported: true, reason: 'synthesized OGG/Opus uploaded to the Meta media endpoint and sent by media ID; Meta audio messages carry no PTT waveform/seconds on the wire, so fidelity metadata is recorded locally only' },
  { feature: 'inbound-media', supported: true, reason: 'voice notes are downloaded by media ID and transcribed; image, video and document arrive with their caption, as on Baileys' },
  { feature: 'group-messaging', supported: false, reason: 'Meta transport addresses verified direct phone numbers only' },
  { feature: 'interactive', supported: true, reason: 'Owner reply buttons and lists for bound direct chats in the 24-hour service window' },
  { feature: 'location', supported: true, reason: 'Cloud API location messages inside the 24-hour service window' },
  { feature: 'live-location', supported: false, reason: 'Meta Cloud API has no live-location send or webhook surface' },
  { feature: 'contact-cards', supported: true, reason: 'Cloud API contacts messages inside the 24-hour service window, owner-selected fields only' },
  { feature: 'call-handling', supported: false, reason: 'Meta Cloud integration receives no inbound voice-call webhook and has no call reject control' },
  { feature: 'message-edit-awareness', supported: false, reason: 'Meta Cloud API delivers no edit or delete webhooks for customer messages, so corrections cannot be observed' }
];

export type TransportKind = 'baileys' | 'meta-cloud';

export function transportCapabilities(mode: TransportKind): TransportFeatureRow[] {
  return (mode === 'meta-cloud' ? META_CLOUD_FEATURES : BAILEYS_FEATURES).map((row) => Object.assign({}, row));
}

export function supportsFeature(rows: TransportFeatureRow[], feature: TransportFeature): boolean {
  return rows.find((row) => row.feature === feature)?.supported === true;
}
