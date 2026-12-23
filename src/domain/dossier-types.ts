import type { ContactStage } from './types';

/** #625 / #270: contact dossier and dossier fact types, split out of domain/types.ts. */

/** #625: lifecycle of one dossier fact/commitment against message corrections (#495). */
export type DossierFactStatus = 'active' | 'stale' | 'retracted' | 'superseded';

/** #625: where a dossier record came from; `unknown` marks pre-provenance legacy rows. */
export type DossierFactProvenance = 'extraction' | 'operator' | 'unknown';

/** #625: why a dossier record stopped asserting its text. */
export type DossierRetractReason = 'source_edited' | 'source_deleted' | 'support_vanished' | 'operator';

/**
 * #625: one dossier fact or commitment with its message provenance. Only
 * `active` records project into `ContactDossier.facts`/`commitments` (and
 * therefore into model context); `stale` records wait for re-extraction,
 * `retracted`/`superseded` records are tombstones kept for audit.
 */
export interface DossierFactRecord {
  id: string;
  text: string;
  /** Messages that support this record; empty for operator/unknown provenance. */
  sourceMessageIds: string[];
  provenance: DossierFactProvenance;
  status: DossierFactStatus;
  createdAt: number;
  updatedAt: number;
  staleSince?: number;
  retractedAt?: number;
  retractReason?: DossierRetractReason;
  supersededById?: string;
}

export interface ContactDossier {
  chatId: string;
  name: string;
  phone?: string;
  stage: ContactStage;
  /** Active fact texts only (#625): stale/retracted records never project here. */
  facts: string[];
  /** Active commitment texts only (#625). */
  commitments: string[];
  /** #625: full fact records incl. provenance and tombstones. */
  factRecords?: DossierFactRecord[];
  /** #625: full commitment records incl. provenance and tombstones. */
  commitmentRecords?: DossierFactRecord[];
  preferredTone?: string;
  notes?: string;
  updatedAt: number;
}
