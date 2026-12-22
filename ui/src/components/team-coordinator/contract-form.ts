/**
 * #304: the delegation contract as the CEO panel reads and edits it. Pure
 * helpers beside the panel, so the parsing and form rules stay testable
 * without rendering.
 */

/** The delegation contract a task carries, exactly as the store returns it. */
export interface ContractView {
  deliverable: string;
  doneWhen: string[];
  dueAt: number | null;
  authority: 'report_only' | 'decide_within_scope' | 'needs_ceo_approval';
  scopeNotes: string | null;
  checkInEveryMinutes: number | null;
  verifier: 'ceo' | 'none' | { rosterMemberId: string };
  criticality: 'low' | 'normal' | 'high';
  revision: number;
}

/** #304 remainder: one audited contract write, as the history endpoint returns it. */
export interface ContractAuditView {
  revision: number;
  previousRevision: number;
  actor: 'capture' | 'panel';
  changedFields: string[];
  createdAt: number;
}

/** The editor's form state; empty strings mean "not set" for the nullable fields. */
export interface ContractForm {
  deliverable: string;
  doneWhen: [string, string, string];
  dueAtLocal: string;
  authority: ContractView['authority'];
  scopeNotes: string;
  checkInEveryMinutes: string;
  verifier: string;
  criticality: ContractView['criticality'];
  /**
   * The stored deadline the editor opened with. While `dueAtLocal` still shows it unchanged, the
   * save keeps this exact timestamp, so seconds and the DST offset are never lost to the
   * minute-precision local field.
   */
  dueAtOriginal?: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRosterVerifier(value: unknown): value is { rosterMemberId: string } {
  return isRecord(value) && typeof value.rosterMemberId === 'string' && value.rosterMemberId.length > 0;
}

/**
 * Reads the contract whole or not at all. A partial contract is treated as absent,
 * mirroring the store, so the panel never renders half a promise.
 */
export function parseContract(value: unknown): ContractView | null {
  if (!isRecord(value)) return null;
  const { deliverable, doneWhen, dueAt, authority, scopeNotes, checkInEveryMinutes, verifier, criticality, revision } = value;
  if (typeof deliverable !== 'string' || !deliverable.trim()) return null;
  if (!Array.isArray(doneWhen) || doneWhen.length < 1 || doneWhen.length > 3 ||
      !doneWhen.every((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)) return null;
  if (dueAt !== null && (typeof dueAt !== 'number' || !Number.isFinite(dueAt))) return null;
  if (authority !== 'report_only' && authority !== 'decide_within_scope' && authority !== 'needs_ceo_approval') return null;
  if (scopeNotes !== null && typeof scopeNotes !== 'string') return null;
  if (checkInEveryMinutes !== null && (typeof checkInEveryMinutes !== 'number' || !Number.isInteger(checkInEveryMinutes))) return null;
  if (verifier !== 'ceo' && verifier !== 'none' && !isRosterVerifier(verifier)) return null;
  if (criticality !== 'low' && criticality !== 'normal' && criticality !== 'high') return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  return {
    deliverable,
    doneWhen: [...doneWhen],
    dueAt,
    authority,
    scopeNotes,
    checkInEveryMinutes,
    verifier: verifier === 'ceo' || verifier === 'none' ? verifier : { rosterMemberId: verifier.rosterMemberId },
    criticality,
    revision,
  };
}

export function parseContractHistory(value: unknown): ContractAuditView[] {
  if (!Array.isArray(value)) return [];
  const result: ContractAuditView[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.revision !== 'number' || typeof item.createdAt !== 'number') continue;
    result.push({
      revision: item.revision,
      previousRevision: typeof item.previousRevision === 'number' ? item.previousRevision : 0,
      actor: item.actor === 'panel' ? 'panel' : 'capture',
      changedFields: Array.isArray(item.changedFields)
        ? item.changedFields.filter((entry): entry is string => typeof entry === 'string')
        : [],
      createdAt: item.createdAt,
    });
  }
  return result;
}

function pad(part: number): string {
  return String(part).padStart(2, '0');
}

function toLocalInputValue(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Parses the local field. In the repeated hour of a DST fall-back a wall time names two instants;
 * the earlier one is chosen on purpose, so the same input always yields the same deadline.
 */
function parseLocalInputValue(value: string): number | null {
  const parsed = new Date(value).getTime();
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  const hourEarlier = parsed - 3_600_000;
  return toLocalInputValue(hourEarlier) === value ? hourEarlier : parsed;
}

export function contractFormOf(contract: ContractView | null): ContractForm {
  return {
    deliverable: contract?.deliverable ?? '',
    doneWhen: [contract?.doneWhen[0] ?? '', contract?.doneWhen[1] ?? '', contract?.doneWhen[2] ?? ''],
    dueAtLocal: contract?.dueAt ? toLocalInputValue(contract.dueAt) : '',
    authority: contract?.authority ?? 'needs_ceo_approval',
    scopeNotes: contract?.scopeNotes ?? '',
    checkInEveryMinutes: contract?.checkInEveryMinutes !== null && contract?.checkInEveryMinutes !== undefined
      ? String(contract.checkInEveryMinutes)
      : '',
    // A roster-member verifier cannot settle yet; the verified CEO does, so the editor shows that.
    verifier: contract?.verifier === 'none' ? 'none' : 'ceo',
    criticality: contract?.criticality ?? 'normal',
    dueAtOriginal: contract?.dueAt ?? null,
  };
}

/** Client-side mirror of the server bounds; the server stays the authority. */
export function validateContractForm(form: ContractForm): { ok: true; contract: Omit<ContractView, 'revision'> } | { ok: false } {
  const deliverable = form.deliverable.trim();
  const doneWhen = form.doneWhen.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (!deliverable || deliverable.length > 300) return { ok: false };
  if (doneWhen.length < 1 || doneWhen.length > 3 || doneWhen.some((entry) => entry.length > 200)) return { ok: false };
  let dueAt: number | null = null;
  if (form.dueAtLocal) {
    const original = form.dueAtOriginal ?? null;
    if (original !== null && toLocalInputValue(original) === form.dueAtLocal) {
      dueAt = original;
    } else {
      const parsed = parseLocalInputValue(form.dueAtLocal);
      if (parsed === null) return { ok: false };
      dueAt = parsed;
    }
  }
  if (form.scopeNotes.length > 2_000) return { ok: false };
  let checkInEveryMinutes: number | null = null;
  if (form.checkInEveryMinutes.trim()) {
    const parsed = Number(form.checkInEveryMinutes);
    if (!Number.isInteger(parsed) || parsed < 5 || parsed > 10_080) return { ok: false };
    checkInEveryMinutes = parsed;
  }
  const verifier: ContractView['verifier'] = form.verifier === 'none' ? 'none' : 'ceo';
  return {
    ok: true,
    contract: {
      deliverable,
      doneWhen,
      dueAt,
      authority: form.authority,
      scopeNotes: form.scopeNotes.trim() ? form.scopeNotes : null,
      checkInEveryMinutes,
      verifier,
      criticality: form.criticality,
    },
  };
}
