import { InteractiveComposer } from './InteractiveComposer';
import { FlowComposer } from './FlowComposer';
import { PollComposer } from './PollComposer';
import { LocationContactComposer } from './LocationContactComposer';
import { LiveShareControl } from './LiveShareControl';
import { canComposeFlow } from '../lib/flow-composer';
import { canComposeInteractive } from '../lib/interactive-composer';
import { canComposePoll } from '../lib/poll-composer';
import { canComposeLocationContact } from '../lib/location-contact-composer';
import { canShareLiveLocation } from '../lib/live-share';

export interface ComposerExtrasProps {
  chatId: string;
  isGroup: boolean;
  interactiveEnabled: boolean;
  flowEnabled: boolean;
  flowUnavailableReason?: string;
  pollEnabled: boolean;
  locationContactEnabled: boolean;
  liveLocationEnabled: boolean;
}

/**
 * The extra ways to send under the composer (choices, Flow, poll, location, live location), as one row of
 * compact disclosures so the conversation keeps its height until the owner opens one.
 */
export function ComposerExtras({
  chatId, isGroup, interactiveEnabled, flowEnabled, flowUnavailableReason, pollEnabled, locationContactEnabled, liveLocationEnabled,
}: ComposerExtrasProps) {
  return (
    <div className="wa-composer-extras">
      {canComposeInteractive(chatId, isGroup, interactiveEnabled) && <InteractiveComposer key={chatId} chatId={chatId} />}
      {!isGroup && (
        <FlowComposer key={`flow-${chatId}`} chatId={chatId} available={canComposeFlow(chatId, isGroup, flowEnabled)} unavailableReason={flowUnavailableReason} />
      )}
      {canComposePoll(chatId, isGroup, pollEnabled) && <PollComposer key={`poll-${chatId}`} chatId={chatId} />}
      {canComposeLocationContact(locationContactEnabled) && <LocationContactComposer key={`lc-${chatId}`} chatId={chatId} />}
      {canShareLiveLocation(liveLocationEnabled) && <LiveShareControl key={`live-${chatId}`} chatId={chatId} />}
    </div>
  );
}
