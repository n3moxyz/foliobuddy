import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../lib/logger.js';
import type { TigerDeviceLogin, TigerDevicePoll } from '../services/brokers/tigerAuth.js';
import {
  TIGER_LOGIN_FAILURE_TTL_MS,
  TigerLoginManager,
  type TigerLoginFailure,
  TIGER_LOGIN_START_COOLDOWN_MS,
} from '../services/brokers/tigerLogin.js';
import { TigerOAuthError } from '../services/brokers/tigerOAuth.js';

// Fictional values, distinctive so a leak anywhere is easy to find.
const CLIENT = 'fake-client-id-0001';
const DEVICE_CODE = 'fake-device-canary-6b1f9e02';
const REFRESH = 'fake-refresh-canary-8d2e41b7';
const GRANT = { accessToken: 'fake-access-canary-1c2d', refreshToken: REFRESH };
const ALICE = 'user-alice';
const BOB = 'user-bob';
const START = Date.parse('2026-12-14T02:00:00.000Z');

const login = (overrides: Partial<TigerDeviceLogin> = {}): TigerDeviceLogin => ({
  metadata: {} as TigerDeviceLogin['metadata'],
  deviceCode: DEVICE_CODE,
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://www.example-tiger.test/device?user_code=ABCD-EFGH',
  expiresInMs: 600_000,
  intervalMs: 5_000,
  ...overrides,
});
const pending: TigerDevicePoll = { status: 'pending' };
const granted: TigerDevicePoll = { status: 'granted', grant: GRANT };
const tigerError = (reason: TigerOAuthError['reason']) => new TigerOAuthError(reason, 'fixed', 409);

type PollStep = TigerDevicePoll | Error | (() => TigerDevicePoll | Promise<TigerDevicePoll>);

/** A manager on a fake clock: each sleep advances time, so a whole login runs at once. */
function harness(polls: PollStep[], limit?: number) {
  let time = START;
  const sleeps: number[] = [];
  const deps = {
    start: vi.fn(async () => login()),
    poll: vi.fn(async () => {
      const step = polls.shift();
      if (!step) throw new Error('unexpected poll');
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step() : step;
    }),
    complete: vi.fn(async (): Promise<'ok' | TigerLoginFailure> => 'ok'),
    revoke: vi.fn(async () => true),
    clock: {
      now: () => time,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        time += ms;
      },
    },
  };
  return {
    deps,
    sleeps,
    manager: new TigerLoginManager(deps, limit),
    advance: (ms: number) => (time += ms),
  };
}

beforeEach(() => vi.clearAllMocks());

describe('TigerLoginManager', () => {
  it('shows the code and link, never the device code', async () => {
    const h = harness([() => new Promise<TigerDevicePoll>(() => undefined)]);
    const view = await h.manager.start(ALICE, CLIENT);
    expect(view).toEqual({
      state: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://www.example-tiger.test/device?user_code=ABCD-EFGH',
      expiresAt: new Date(START + 600_000).toISOString(),
    });
    expect(h.manager.status(ALICE)).toEqual(view);
    expect(h.manager.status(BOB)).toBeNull();
    expect(inspect([view, h.manager.status(ALICE)])).not.toContain(DEVICE_CODE);
  });

  it('polls at Tiger’s interval, saves the approved login and forgets it', async () => {
    const h = harness([pending, pending, granted]);
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.sleeps).toEqual([5_000, 5_000, 5_000]);
    expect(h.deps.poll).toHaveBeenCalledWith(login(), CLIENT);
    expect(h.deps.complete).toHaveBeenCalledWith(ALICE, GRANT, expect.any(Function));
    expect(h.deps.revoke).not.toHaveBeenCalled();
    expect(h.manager.status(ALICE)).toBeNull();
  });

  it('waits 5 seconds longer after each slow-down', async () => {
    const h = harness([{ status: 'slow-down' }, { status: 'slow-down' }, granted]);
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.sleeps).toEqual([5_000, 10_000, 15_000]);
  });

  it('returns the waiting login instead of asking Tiger for another code', async () => {
    const h = harness([() => new Promise<TigerDevicePoll>(() => undefined)]);
    const first = await h.manager.start(ALICE, CLIENT);
    expect(await h.manager.start(ALICE, CLIENT)).toEqual(first);
    expect(h.deps.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a second start while the first is still asking Tiger', async () => {
    const h = harness([granted]);
    let release!: (value: TigerDeviceLogin) => void;
    h.deps.start.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const first = h.manager.start(ALICE, CLIENT);
    expect(await h.manager.start(ALICE, CLIENT)).toBe('starting');
    release(login());
    expect(await first).toMatchObject({ state: 'pending' });
    await h.manager.idle();
  });

  it('holds a bounded number of logins', async () => {
    const h = harness([() => new Promise<TigerDevicePoll>(() => undefined)], 1);
    await h.manager.start(ALICE, CLIENT);
    expect(await h.manager.start(BOB, CLIENT)).toBe('full');
    h.manager.cancel(ALICE);
    h.deps.poll.mockImplementation(() => new Promise<TigerDevicePoll>(() => undefined));
    expect(await h.manager.start(BOB, CLIENT)).toMatchObject({ state: 'pending' });
  });

  it('lets a failed start through, so the route can answer with its fixed text', async () => {
    const h = harness([]);
    h.deps.start.mockRejectedValueOnce(tigerError('unavailable'));
    await expect(h.manager.start(ALICE, CLIENT)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(h.manager.status(ALICE)).toBeNull();
    // The failed start leaves nothing behind, so the next one runs after the cooldown.
    h.advance(TIGER_LOGIN_START_COOLDOWN_MS);
    h.deps.poll.mockResolvedValueOnce(granted);
    expect(await h.manager.start(ALICE, CLIENT)).toMatchObject({ state: 'pending' });
    await h.manager.idle();
  });

  it.each(['denied', 'login-expired', 'not-read-only', 'rejected'] as const)(
    'reports %s and stops polling',
    async (reason) => {
      const h = harness([pending, tigerError(reason)]);
      await h.manager.start(ALICE, CLIENT);
      await h.manager.idle();
      expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason });
      expect(h.deps.poll).toHaveBeenCalledTimes(2);
      expect(h.deps.complete).not.toHaveBeenCalled();
      h.advance(TIGER_LOGIN_FAILURE_TTL_MS);
      expect(h.manager.status(ALICE)).toBeNull();
    }
  );

  it('keeps polling through a short Tiger outage', async () => {
    const h = harness([tigerError('unavailable'), tigerError('rate-limited'), pending, granted]);
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.complete).toHaveBeenCalledTimes(1);
  });

  it('gives up after five failed polls in a row', async () => {
    const h = harness(Array.from({ length: 5 }, () => tigerError('unavailable')));
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason: 'unavailable' });
    expect(h.deps.poll).toHaveBeenCalledTimes(5);
  });

  it('expires at Tiger’s deadline without another poll', async () => {
    const h = harness(Array.from({ length: 200 }, () => pending));
    h.deps.start.mockResolvedValueOnce(login({ expiresInMs: 60_000, intervalMs: 25_000 }));
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.poll).toHaveBeenCalledTimes(2);
    expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason: 'login-expired' });
  });

  it.each(['multiple-accounts', 'no-account', 'account-changed'] as const)(
    'revokes the tokens when the login cannot be saved (%s)',
    async (reason) => {
      const h = harness([granted]);
      h.deps.complete.mockResolvedValueOnce(reason);
      await h.manager.start(ALICE, CLIENT);
      await h.manager.idle();
      expect(h.deps.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
      expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason });
    }
  );

  it('revokes the tokens when saving throws, and reports a fixed code', async () => {
    const h = harness([granted, granted]);
    h.deps.complete.mockRejectedValueOnce(new Error(`database said ${REFRESH}`));
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
    expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason: 'error' });

    h.deps.complete.mockRejectedValueOnce(tigerError('forbidden'));
    h.advance(TIGER_LOGIN_START_COOLDOWN_MS);
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.manager.status(ALICE)).toEqual({ state: 'failed', reason: 'forbidden' });
  });

  it('revokes tokens that arrive after a cancel, and saves nothing', async () => {
    const h = harness([]);
    h.deps.poll.mockImplementationOnce(async () => {
      h.manager.cancel(ALICE);
      return granted;
    });
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.complete).not.toHaveBeenCalled();
    expect(h.deps.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
    expect(h.manager.status(ALICE)).toBeNull();
  });

  it('saves nothing when the cancel arrives while the login is being saved', async () => {
    const h = harness([granted]);
    // The real save checks `current` right before it writes.
    h.deps.complete.mockImplementationOnce((async (
      _userId: string,
      _grant: unknown,
      current: () => boolean
    ) => {
      const cancelled = h.manager.cancel(ALICE);
      const outcome = current() ? 'ok' : 'cancelled';
      void cancelled;
      return outcome;
    }) as never);
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
    expect(h.manager.status(ALICE)).toBeNull();
  });

  it('makes a cancel wait for a save already in flight', async () => {
    const h = harness([granted]);
    let release!: () => void;
    h.deps.complete.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve('ok')))
    );
    await h.manager.start(ALICE, CLIENT);
    await vi.waitFor(() => expect(h.deps.complete).toHaveBeenCalled());
    let done = false;
    const cancelled = h.manager.cancel(ALICE).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await cancelled;
    expect(done).toBe(true);
  });

  it('drops a login cancelled while Tiger was still answering the start', async () => {
    const h = harness([]);
    h.deps.start.mockImplementationOnce(async () => {
      void h.manager.cancel(ALICE);
      return login();
    });
    expect(await h.manager.start(ALICE, CLIENT)).toBe('cancelled');
    await h.manager.idle();
    expect(h.manager.status(ALICE)).toBeNull();
    expect(h.deps.poll).not.toHaveBeenCalled();
  });

  it('lets one user start only one new login in the cooldown', async () => {
    const h = harness([]);
    h.deps.poll.mockImplementation(() => new Promise<TigerDevicePoll>(() => undefined));
    await h.manager.start(ALICE, CLIENT);
    await h.manager.cancel(ALICE);
    expect(await h.manager.start(ALICE, CLIENT)).toBe('cooldown');
    expect(await h.manager.start(BOB, CLIENT)).toMatchObject({ state: 'pending' });
    h.advance(TIGER_LOGIN_START_COOLDOWN_MS);
    expect(await h.manager.start(ALICE, CLIENT)).toMatchObject({ state: 'pending' });
    expect(h.deps.start).toHaveBeenCalledTimes(3);
  });

  it('stops polling a cancelled login and leaves no failure', async () => {
    const h = harness([]);
    h.deps.poll.mockImplementationOnce(async () => {
      h.manager.cancel(ALICE);
      return pending;
    });
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    expect(h.deps.poll).toHaveBeenCalledTimes(1);
    expect(h.manager.status(ALICE)).toBeNull();
  });

  it('logs fixed codes only', async () => {
    const h = harness([granted]);
    h.deps.complete.mockRejectedValueOnce(new Error(`${REFRESH} ${DEVICE_CODE}`));
    await h.manager.start(ALICE, CLIENT);
    await h.manager.idle();
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
    expect(logged).toContain('error');
    for (const secret of [REFRESH, DEVICE_CODE, GRANT.accessToken, ALICE])
      expect(logged).not.toContain(secret);
  });
});
