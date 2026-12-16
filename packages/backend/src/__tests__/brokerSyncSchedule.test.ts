import { describe, expect, it } from 'vitest';
import {
  BROKER_SYNC_CATCH_UP_MS,
  defaultBrokerSyncHour,
  dueBrokerSync,
  resolveBrokerSync,
} from '../lib/brokerSyncSchedule.js';

const at = (iso: string) => new Date(iso);
const SGT = { snapshotTimezone: 'Asia/Singapore', brokerSyncHour: null };

describe('the default sync hour', () => {
  it('is the local hour that contains 13:00 UTC', () => {
    const day = at('2026-12-16T00:00:00Z');
    expect(defaultBrokerSyncHour('Asia/Singapore', day)).toBe(21);
    expect(defaultBrokerSyncHour('Asia/Tokyo', day)).toBe(22);
    expect(defaultBrokerSyncHour('UTC', day)).toBe(13);
    expect(defaultBrokerSyncHour('Asia/Kolkata', day)).toBe(18);
  });

  it('follows daylight saving time, so it stays after the Flex report is built', () => {
    expect(defaultBrokerSyncHour('America/New_York', at('2026-12-16T00:00:00Z'))).toBe(8);
    expect(defaultBrokerSyncHour('America/New_York', at('2026-07-16T00:00:00Z'))).toBe(9);
  });

  it('uses a stored hour, and the default for a missing or corrupted one', () => {
    const day = at('2026-12-16T00:00:00Z');
    expect(resolveBrokerSync({ ...SGT, brokerSyncHour: 7 }, day)).toEqual({
      hour: 7,
      timeZone: 'Asia/Singapore',
      isDefault: false,
    });
    expect(resolveBrokerSync({ ...SGT, brokerSyncHour: 24 }, day)).toMatchObject({
      hour: 21,
      isDefault: true,
    });
    expect(resolveBrokerSync({ snapshotTimezone: 'Mars/Olympus' }, day)).toMatchObject({
      hour: 21,
      timeZone: 'Asia/Singapore',
    });
  });
});

describe('due runs', () => {
  it('is due from the scheduled time, named by the local date', () => {
    expect(dueBrokerSync(at('2026-12-16T12:10:00Z'), SGT)).toBeNull();
    expect(dueBrokerSync(at('2026-12-16T13:10:00Z'), SGT)).toEqual({
      scheduledLocalDate: '2026-12-16',
      scheduledAt: at('2026-12-16T13:00:00Z'),
    });
  });

  it('catches up after a restart, until the catch-up window ends', () => {
    const scheduled = at('2026-12-16T13:00:00Z').getTime();
    expect(dueBrokerSync(new Date(scheduled + BROKER_SYNC_CATCH_UP_MS - 1), SGT)).not.toBeNull();
    expect(dueBrokerSync(new Date(scheduled + BROKER_SYNC_CATCH_UP_MS), SGT)).toBeNull();
  });

  it('keeps a late-evening run on its own date after local midnight', () => {
    // 23:00 Singapore is 15:00 UTC. 01:30 the next local day is still in the window.
    const late = { ...SGT, brokerSyncHour: 23 };
    expect(dueBrokerSync(at('2026-12-16T17:30:00Z'), late)).toEqual({
      scheduledLocalDate: '2026-12-16',
      scheduledAt: at('2026-12-16T15:00:00Z'),
    });
  });

  it('uses the chosen hour in the user’s own zone', () => {
    const tokyo = { snapshotTimezone: 'Asia/Tokyo', brokerSyncHour: 6 };
    expect(dueBrokerSync(at('2026-12-15T21:10:00Z'), tokyo)).toEqual({
      scheduledLocalDate: '2026-12-16',
      scheduledAt: at('2026-12-15T21:00:00Z'),
    });
    expect(dueBrokerSync(at('2026-12-16T13:10:00Z'), tokyo)).toBeNull();
  });
});
