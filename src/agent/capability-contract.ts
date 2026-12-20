/**
 * #208: the capability contract a client negotiates before it uses the owner's agent surface.
 *
 * The attach gateway already negotiates its own transport protocol; this is the same idea one level up,
 * for the capabilities themselves. A declaration says what a capability needs; availability is derived
 * from what the runtime actually has, so a missing dependency is reported instead of crashing a caller,
 * and an incompatible contract version is refused instead of being served a shape it cannot read.
 */
export const CAPABILITY_CONTRACT_VERSION = 1;

/** One capability the runtime can offer, and the dependencies it needs to be usable. */
export type CapabilityDependency = 'salesAgent' | 'planner' | 'registry' | 'operator' | 'webScout' | 'documents' | 'knowledge' | 'voiceTranscription' | 'voiceSynthesis' | 'draftGeneration';

export interface CapabilityDeclaration {
  id: string;
  /** The capability's own contract version; a change to its response shape increments this. */
  version: number;
  /** Keys the runtime must hold for the capability to be available. */
  requires: readonly CapabilityDependency[];
}

export const CAPABILITY_DECLARATIONS: readonly CapabilityDeclaration[] = [
  { id: 'sales', version: 1, requires: ['salesAgent', 'registry'] },
  { id: 'planner', version: 1, requires: ['planner', 'registry'] },
  { id: 'operator', version: 1, requires: ['operator', 'registry', 'knowledge'] },
  { id: 'web_scout', version: 1, requires: ['webScout'] },
  { id: 'documents', version: 1, requires: ['documents', 'knowledge'] },
  { id: 'knowledge', version: 1, requires: ['knowledge'] },
  // #258 slice 3: speech capabilities negotiate like web_scout — present
  // only when the corresponding capability slot can actually do the work.
  { id: 'voice_transcription', version: 1, requires: ['voiceTranscription'] },
  { id: 'voice_synthesis', version: 1, requires: ['voiceSynthesis'] },
  // #258 slice 4: objective drafting negotiates the same way — present only
  // when the draft slot can honor its pinned single-shot contract.
  { id: 'objective_draft', version: 1, requires: ['draftGeneration'] },
];

export interface CapabilityAvailability {
  id: string;
  version: number;
  available: boolean;
  /** The dependencies this runtime does not have, in declaration order. Empty when available. */
  missing: string[];
}

/**
 * What each capability can do right now. A capability whose dependency is absent is listed as
 * unavailable with the missing keys; nothing here throws, so a partial install still answers.
 */
export function describeCapabilities(present: (key: CapabilityDependency) => boolean): CapabilityAvailability[] {
  return CAPABILITY_DECLARATIONS.map((declaration) => {
    const missing = declaration.requires.filter((key) => {
      try {
        return !present(key);
      } catch {
        // A dependency check that itself fails counts as missing, never as available.
        return true;
      }
    });
    return { id: declaration.id, version: declaration.version, available: missing.length === 0, missing };
  });
}

export type ContractNegotiation =
  | { ok: true; version: number }
  | { ok: false; code: 'VERSION_MISMATCH' | 'INVALID_VERSION' };

/**
 * A caller that names no version is a legacy caller and gets the current contract, so nothing that
 * worked before this existed stops working. A named version must be the one this runtime serves.
 */
export function negotiateCapabilityContract(requested: unknown): ContractNegotiation {
  if (requested === undefined || requested === null || requested === '') return { ok: true, version: CAPABILITY_CONTRACT_VERSION };
  const parsed = typeof requested === 'number'
    ? requested
    : typeof requested === 'string' && /^\d{1,4}$/.test(requested.trim()) ? Number(requested.trim()) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1) return { ok: false, code: 'INVALID_VERSION' };
  if (parsed !== CAPABILITY_CONTRACT_VERSION) return { ok: false, code: 'VERSION_MISMATCH' };
  return { ok: true, version: CAPABILITY_CONTRACT_VERSION };
}
