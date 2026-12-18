/**
 * #416: a held reply renders from its own note, whatever kind of hold it is.
 *
 * The hold kinds are shared with the backend, and the backend can learn a new one before this build
 * does. So the cockpit accepts any hold that carries a kind and a note: an unrecognised kind shows
 * as a generic held draft with its note instead of the draft disappearing from the queue.
 */
export interface RenderableHold {
  kind: string;
  handoffNote: string;
  [key: string]: unknown;
}

export function isRenderableHold(value: unknown): value is RenderableHold {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!('kind' in value) || !('handoffNote' in value)) return false;
  return typeof value.kind === 'string' && value.kind.length > 0 && typeof value.handoffNote === 'string';
}
