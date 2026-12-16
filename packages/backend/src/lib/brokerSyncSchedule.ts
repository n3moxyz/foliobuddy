import {
  getLocalParts,
  isValidSnapshotHour,
  resolvePreference,
  scheduledSnapshotAt,
} from './snapshotSchedule.js';

/**
 * When the daily automatic broker sync runs for a user. The hour is local, in the user's
 * snapshot timezone (`User.snapshotTimezone`). `User.brokerSyncHour` null means the default.
 *
 * The default is the local hour that contains 13:00 UTC: 21:00 in Singapore. By then IBKR
 * has normally built the Flex report for the previous US session (by 12:00 UTC), the Asian
 * markets have closed, and the US market has not opened. It is hours before the 05:00
 * daily snapshot, so that snapshot values the synced holdings. In zones with half-hour
 * offsets the hour starts up to 45 minutes earlier, still after 12:00 UTC.
 */
export const DEFAULT_BROKER_SYNC_UTC_HOUR = 13;

const HOUR_MS = 3_600_000;
/** A run missed by a restart or a deploy still starts this long after its time. */
export const BROKER_SYNC_CATCH_UP_MS = 3 * HOUR_MS;

export interface BrokerSyncPreference {
  snapshotTimezone?: string | null;
  brokerSyncHour?: number | null;
}

/** The default local hour in `timeZone`, on the UTC date of `instant`. */
export function defaultBrokerSyncHour(timeZone: string, instant: Date = new Date()): number {
  const anchor = new Date(
    Date.UTC(
      instant.getUTCFullYear(),
      instant.getUTCMonth(),
      instant.getUTCDate(),
      DEFAULT_BROKER_SYNC_UTC_HOUR
    )
  );
  return getLocalParts(anchor, timeZone).hour;
}

/** The user's sync hour and zone. A bad stored value falls back to the defaults. */
export function resolveBrokerSync(
  pref: BrokerSyncPreference | null | undefined,
  instant: Date = new Date()
): { hour: number; timeZone: string; isDefault: boolean } {
  const { timeZone } = resolvePreference({ snapshotTimezone: pref?.snapshotTimezone ?? undefined });
  if (isValidSnapshotHour(pref?.brokerSyncHour))
    return { hour: pref.brokerSyncHour, timeZone, isDefault: false };
  return { hour: defaultBrokerSyncHour(timeZone, instant), timeZone, isDefault: true };
}

/** The local calendar date of `instant` in `timeZone`, as YYYY-MM-DD. */
export function localDateKey(instant: Date, timeZone: string): string {
  const { year, month, day } = getLocalParts(instant, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The run due at `now`, or null. A run is due from its scheduled time until the catch-up
 * window ends. The local date of the scheduled time names the run: the claim key.
 */
export function dueBrokerSync(
  now: Date,
  pref: BrokerSyncPreference | null | undefined
): { scheduledLocalDate: string; scheduledAt: Date } | null {
  // Today's run, or yesterday's late run just after local midnight.
  for (const probe of [now, new Date(now.getTime() - BROKER_SYNC_CATCH_UP_MS)]) {
    const { hour, timeZone } = resolveBrokerSync(pref, probe);
    const scheduledAt = scheduledSnapshotAt(probe, timeZone, hour);
    const elapsed = now.getTime() - scheduledAt.getTime();
    if (elapsed >= 0 && elapsed < BROKER_SYNC_CATCH_UP_MS)
      return { scheduledLocalDate: localDateKey(scheduledAt, timeZone), scheduledAt };
  }
  return null;
}
