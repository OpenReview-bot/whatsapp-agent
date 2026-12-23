/** #270: JSON scrubbers that remove one contact from rosters, JID arrays and approval payloads, split out of data-subject.ts. */

/** Roster entries naming the contact: exact key, or the phone user part of a JID. */
export function rosterRemovals(participantsJson: string, keySet: ReadonlySet<string>, digits: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(participantsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const removed: string[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') continue;
    const jid = Reflect.get(entry, 'jid');
    if (typeof jid !== 'string') continue;
    const userPart = jid.split('@')[0]?.split(':')[0];
    if (keySet.has(jid) || userPart === digits) removed.push(jid);
  }
  return removed;
}

export function jidNamesContact(jid: string, keySet: ReadonlySet<string>, digits: string): boolean {
  const userPart = jid.split('@')[0]?.split(':')[0];
  return keySet.has(jid) || userPart === digits;
}

/** #501 slice 2: a JSON array of JIDs (group_admin_audit.targets_json) minus the contact. */
export function scrubJidArray(json: string, keySet: ReadonlySet<string>, digits: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const kept = parsed.filter((entry) => typeof entry !== 'string' || !jidNamesContact(entry, keySet, digits));
  return kept.length === parsed.length ? undefined : JSON.stringify(kept);
}

/** #501 slice 2: an approval payload's participants array minus the contact. */
export function scrubApprovalPayload(json: string, keySet: ReadonlySet<string>, digits: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const participants = Reflect.get(parsed, 'participants');
  if (!Array.isArray(participants)) return undefined;
  const kept = participants.filter((entry) => typeof entry !== 'string' || !jidNamesContact(entry, keySet, digits));
  if (kept.length === participants.length) return undefined;
  return JSON.stringify({ ...parsed, participants: kept });
}

export function scrubRoster(participantsJson: string, keySet: ReadonlySet<string>, digits: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(participantsJson);
  } catch {
    return participantsJson;
  }
  if (!Array.isArray(parsed)) return participantsJson;
  const removed = new Set(rosterRemovals(participantsJson, keySet, digits));
  return JSON.stringify(parsed.filter((entry) => {
    if (entry === null || typeof entry !== 'object') return true;
    const jid = Reflect.get(entry, 'jid');
    return typeof jid !== 'string' || !removed.has(jid);
  }));
}
