/**
 * #463: whether a conversion may leave this app for a given contact at all.
 *
 * Two opt-out records already exist and this module invents no third list: the broadcast
 * opt-outs keyed by chat, and the follow-up opt-outs keyed by brand and contact. Either one
 * suppresses, because a customer who told any part of this app to stop has told the app.
 *
 * The verdict is three-valued on purpose. A source that throws has not said "this contact is
 * fine"; it has said nothing, and sending on silence is how an opted-out customer gets
 * reported to an ad platform. So a throw with no proven suppression is `unknown`, and every
 * caller treats `unknown` as "not yet": planning skips, the flush defers, nothing is sent
 * and nothing is dropped.
 */
export type SuppressionVerdict = 'clear' | 'suppressed' | 'unknown';

export type SuppressionChecker = (brandId: string, chatId: string) => SuppressionVerdict;

export interface SuppressionSources {
  /** Broadcast opt-outs, keyed by chat id (BroadcastStore.isOptedOut). */
  isBroadcastOptedOut?: (chatId: string) => boolean;
  /** Follow-up opt-outs, keyed by brand and contact id (FollowUpStore.isOptedOut). */
  isFollowUpOptedOut?: (brandId: string, contactId: string) => boolean;
  /**
   * Resolves a chat to its directory contact id. A follow-up opt-out can be recorded under
   * either id, so both are asked; an unresolvable chat is still asked about under its own id.
   */
  resolveContactId?: (brandId: string, chatId: string) => string | undefined;
}

export function createOptOutSuppressionChecker(sources: SuppressionSources): SuppressionChecker {
  return (brandId, chatId) => {
    let sawSource = false;
    let sawFailure = false;
    const ask = (question: () => boolean): boolean => {
      sawSource = true;
      try {
        return question();
      } catch {
        sawFailure = true;
        return false;
      }
    };

    const broadcast = sources.isBroadcastOptedOut;
    if (broadcast && ask(() => broadcast(chatId))) return 'suppressed';

    const followUp = sources.isFollowUpOptedOut;
    if (followUp) {
      if (ask(() => followUp(brandId, chatId))) return 'suppressed';
      const resolve = sources.resolveContactId;
      if (resolve) {
        let contactId: string | undefined;
        try {
          contactId = resolve(brandId, chatId);
        } catch {
          sawFailure = true;
        }
        if (contactId && contactId !== chatId && ask(() => followUp(brandId, contactId))) return 'suppressed';
      }
    }

    if (!sawSource || sawFailure) return 'unknown';
    return 'clear';
  };
}
