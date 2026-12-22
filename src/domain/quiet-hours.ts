/**
 * #211: quiet hours for automated proactive sends.
 *
 * A window is [from, to) in local hours of one IANA zone. `from > to` wraps past midnight
 * (21-9 means 21:00 to 09:00), and `from === to` means no quiet window. A send that falls
 * inside the window is deferred to the first minute after it ends, never dropped.
 */
export interface QuietHours {
  from: number;
  to: number;
  timeZone: string;
}

function localHourAt(at: number, timeZone: string): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).find((part) => part.type === 'hour')?.value);
}

/** True while the local clock in the window's zone sits inside [from, to). */
export function isQuietHour(now: number, quiet: QuietHours): boolean {
  const hour = localHourAt(now, quiet.timeZone);
  if (quiet.from < quiet.to) return hour >= quiet.from && hour < quiet.to;
  if (quiet.from > quiet.to) return hour >= quiet.from || hour < quiet.to;
  return false;
}

/**
 * The first minute after quiet hours end, in the brand's zone: the next time
 * the local clock reads `to`:00. Checked against the zone so a daylight-saving
 * change does not land an hour off.
 */
export function quietHoursEnd(now: number, timeZone: string, to: number): number {
  const target = to % 24;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now));
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  const hoursAhead = ((target - part('hour')) % 24 + 24) % 24 || 24;
  const candidate = now + hoursAhead * 3_600_000 - part('minute') * 60_000 - part('second') * 1000 - (now % 1000);
  for (const shift of [0, -3_600_000, 3_600_000]) {
    if (candidate + shift > now && localHourAt(candidate + shift, timeZone) === target) return candidate + shift;
  }
  return candidate;
}

function validZone(timeZone: string): boolean {
  try {
    return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

/**
 * `AGENT_PROACTIVE_QUIET_HOURS` ("21-9") and `AGENT_PROACTIVE_QUIET_TZ` (an IANA zone,
 * defaulting to the server's zone). Unset hours keep dispatch unchanged. A value that is
 * set but malformed throws, so a quiet window the owner asked for is never silently ignored.
 */
export function quietHoursFromEnv(env: Record<string, string | undefined> = process.env): QuietHours | undefined {
  const raw = env.AGENT_PROACTIVE_QUIET_HOURS?.trim();
  if (!raw) return undefined;
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(raw);
  const from = match ? Number(match[1]) : Number.NaN;
  const to = match ? Number(match[2]) : Number.NaN;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from > 23 || to > 23) {
    throw new Error('AGENT_PROACTIVE_QUIET_HOURS must look like 21-9 (hours 0 to 23)');
  }
  const timeZone = env.AGENT_PROACTIVE_QUIET_TZ?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!validZone(timeZone)) throw new Error('AGENT_PROACTIVE_QUIET_TZ must be an IANA time zone, like Africa/Cairo');
  return { from, to, timeZone };
}
