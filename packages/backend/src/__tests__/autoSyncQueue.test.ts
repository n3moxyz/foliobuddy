// The hourly tick of the automatic broker sync: who is due, and the claim check.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  flexIds: vi.fn(),
  tigerIds: vi.fn(),
  users: vi.fn(),
  hasClaim: vi.fn(),
  run: vi.fn(),
  admin: vi.fn(),
  loginStatus: vi.fn(),
}));

vi.mock('../lib/prisma.js', () => ({ prisma: { user: { findMany: mocks.users } } }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../lib/authorization.js', () => ({ isAdminUser: mocks.admin }));
vi.mock('../services/brokers/credentialStore.js', () => ({
  IBKR_FLEX: 'ibkr-flex',
  TIGER_OAUTH: 'tiger-oauth',
  ibkrFlexUserIds: mocks.flexIds,
  tigerUserIds: mocks.tigerIds,
  // The runner is replaced below. These are never called.
  fetchStoredIbkrFlexSnapshot: vi.fn(),
  fetchStoredTigerSnapshot: vi.fn(),
  ibkrFlexConnectionHeld: vi.fn(),
  tigerConnectionHeld: vi.fn(),
}));
vi.mock('../services/brokers/autoSyncRecord.js', () => ({ hasAutoSyncClaim: mocks.hasClaim }));
vi.mock('../services/brokers/tigerConnection.js', () => ({
  tigerLogins: { status: mocks.loginStatus, isStarting: () => false },
}));
vi.mock('../services/brokers/brokerAutoSync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/brokers/brokerAutoSync.js')>()),
  runAutoSync: mocks.run,
}));
vi.mock('../services/brokers/tigerSync.js', () => ({ tigerFetchDeps: () => null }));

const { queueDueBrokerSyncs } = await import('../services/brokers/autoSyncQueue.js');
const { FlexJobQueue } = await import('../services/brokers/flexJobQueue.js');

const DEPS = { keyring: {} as any, tiger: {} as any };
// 21:10 in Singapore: the default hour (21) has come. 22:10 in Tokyo: its hour (23) has not.
const NOW = new Date('2026-12-16T13:10:00.000Z');
const SGT = { snapshotTimezone: 'Asia/Singapore', brokerSyncHour: null };

function queues() {
  return { 'ibkr-flex': new FlexJobQueue(), 'tiger-oauth': new FlexJobQueue() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flexIds.mockResolvedValue([]);
  mocks.tigerIds.mockResolvedValue([]);
  mocks.users.mockResolvedValue([]);
  mocks.hasClaim.mockResolvedValue(false);
  mocks.admin.mockReturnValue(true);
  mocks.loginStatus.mockReturnValue(null);
  mocks.run.mockResolvedValue({ result: 'synced' });
});

describe('queueDueBrokerSyncs', () => {
  it('queues each due connection on its own broker’s queue, for that local date', async () => {
    mocks.flexIds.mockResolvedValue(['alice', 'bob']);
    mocks.tigerIds.mockResolvedValue(['alice']);
    mocks.users.mockResolvedValue([
      { id: 'alice', ...SGT },
      { id: 'bob', snapshotTimezone: 'Asia/Tokyo', brokerSyncHour: 23 },
    ]);
    const q = queues();
    await expect(queueDueBrokerSyncs(NOW, DEPS, q)).resolves.toBe(2);
    await Promise.all([q['ibkr-flex'].idle(), q['tiger-oauth'].idle()]);
    expect(mocks.run.mock.calls).toEqual([
      ['alice', 'ibkr-flex', '2026-12-16', DEPS],
      ['alice', 'tiger-oauth', '2026-12-16', DEPS],
    ]);
    expect(mocks.users).toHaveBeenCalledWith({
      where: { id: { in: ['alice', 'bob'] } },
      select: { id: true, snapshotTimezone: true, brokerSyncHour: true },
    });
  });

  it('skips a day another instance or an earlier tick already claimed', async () => {
    mocks.flexIds.mockResolvedValue(['alice']);
    mocks.users.mockResolvedValue([{ id: 'alice', ...SGT }]);
    mocks.hasClaim.mockResolvedValue(true);
    await expect(queueDueBrokerSyncs(NOW, DEPS, queues())).resolves.toBe(0);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('never queues Tiger for a user who is not an admin', async () => {
    mocks.tigerIds.mockResolvedValue(['guest']);
    mocks.users.mockResolvedValue([{ id: 'guest', ...SGT }]);
    mocks.admin.mockReturnValue(false);
    await expect(queueDueBrokerSyncs(NOW, DEPS, queues())).resolves.toBe(0);
    expect(mocks.hasClaim).not.toHaveBeenCalled();
  });

  it('leaves a user whose check is running for the next tick', async () => {
    mocks.flexIds.mockResolvedValue(['alice']);
    mocks.users.mockResolvedValue([{ id: 'alice', ...SGT }]);
    const q = queues();
    let release!: () => void;
    q['ibkr-flex'].enqueue('alice', () => new Promise<void>((resolve) => (release = resolve)));
    await expect(queueDueBrokerSyncs(NOW, DEPS, q)).resolves.toBe(0);
    release();
  });

  it('does nothing when broker connections are off', async () => {
    await expect(queueDueBrokerSyncs(NOW, null, queues())).resolves.toBe(0);
    expect(mocks.flexIds).not.toHaveBeenCalled();
  });
});
