/**
 * IBKR Flex writes dates as `yyyyMMdd` and date-times as `yyyyMMdd;HHmmss`, in US/Eastern.
 * These helpers turn them into UTC instants (epoch milliseconds), or null when the text is
 * not that exact format, names an impossible date, or names a time that does not exist.
 */

const HOUR_MS = 3_600_000;
const DATE = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME = /^(\d{4})(\d{2})(\d{2});(\d{2})(\d{2})(\d{2})$/;

const easternFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** The US/Eastern wall clock at `instant`, encoded as if it were UTC. */
function easternWallClock(instant: number): number {
  const parts: Record<string, number> = {};
  for (const part of easternFormatter.formatToParts(instant))
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/**
 * The instant that a US/Eastern wall clock names. Eastern time is always UTC-4 (EDT) or
 * UTC-5 (EST), so try both and keep the one that reads back as the same wall clock. In the
 * repeated fall-back hour both match, and the earlier (EDT) instant wins. In the skipped
 * spring-forward hour neither matches. IBKR never writes such a time, so it is refused.
 */
function easternInstant(wallClock: number): number | null {
  for (const offsetHours of [4, 5]) {
    const candidate = wallClock + offsetHours * HOUR_MS;
    if (easternWallClock(candidate) === wallClock) return candidate;
  }
  return null;
}

/** A calendar wall clock encoded as UTC, or null for an impossible one such as 20260231. */
function wallClock(fields: string[]): number | null {
  const [year, month, day, hour, minute, second] = fields.map(Number);
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(time);
  const exact =
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second;
  return exact ? time : null;
}

/** A `yyyyMMdd` date at 00:00:00 (`start`) or 23:59:59 (`end`) US/Eastern. */
export function flexDateInstant(value: string, at: 'start' | 'end'): number | null {
  const match = DATE.exec(value);
  const time = at === 'start' ? ['00', '00', '00'] : ['23', '59', '59'];
  const wall = match ? wallClock([...match.slice(1), ...time]) : null;
  return wall === null ? null : easternInstant(wall);
}

/** A `yyyyMMdd;HHmmss` US/Eastern date-time. */
export function flexDateTimeInstant(value: string): number | null {
  const match = DATE_TIME.exec(value);
  const wall = match ? wallClock(match.slice(1)) : null;
  return wall === null ? null : easternInstant(wall);
}
