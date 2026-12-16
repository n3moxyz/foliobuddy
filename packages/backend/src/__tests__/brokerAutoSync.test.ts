// The daily automatic broker sync for one user and connector: what it saves, what it
// leaves for review, and how it fails closed. Synthetic data only.
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAST_TIGER_SYNC,
  SYNC_NOW,
  SYNC_USER,
  asset,
  fakeSyncTx,
  handEntered,
  row,
  tigerCashRow,
  tigerSnapshot,
  type FakeRow,
} from './helpers/tigerSync.js';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';

const state = vi.hoisted(() => ({
  tx: null as any,
  fetchFlex: vi.fn(),
  fetchTiger: vi.fn(),
  held: vi.fn(),
  claim: vi.fn(),
  finish: vi.fn(),
  saveCosts: vi.fn(),
  admin: vi.fn(),
  loginStatus: vi.fn(),
  loginStarting: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    get ibkrSyncRun() {
      return state.tx.ibkrSyncRun;
    },
  },
}));
vi.mock('../lib/logger.js', () => ({ logger: state.logger }));
vi.mock('../lib/authorization.js', () => ({ isAdminUser: state.admin }));
vi.mock('../services/unitTrustNavService.js', () => ({
  navTransaction: (work: (tx: unknown) => unknown) => work(state.tx),
}));
vi.mock('../services/brokers/credentialStore.js', () => ({
  IBKR_FLEX: 'ibkr-flex',
  TIGER_OAUTH: 'tiger-oauth',
  fetchStoredIbkrFlexSnapshot: state.fetchFlex,
  fetchStoredTigerSnapshot: state.fetchTiger,
  ibkrFlexConnectionHeld: state.held,
  tigerConnectionHeld: state.held,
}));
vi.mock('../services/brokers/autoSyncRecord.js', () => ({
  claimAutoSync: state.claim,
  finishAutoSync: state.finish,
}));
vi.mock('../services/brokers/statementCosts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/brokers/statementCosts.js')>()),
  saveStatementCosts: state.saveCosts,
}));
vi.mock('../services/brokers/tigerConnection.js', () => ({
  tigerLogins: { status: state.loginStatus, isStarting: state.loginStarting },
}));

const { runAutoSync, autoSyncBlocked } = await import('../services/brokers/brokerAutoSync.js');

const DEPS = { keyring: {} as any, tiger: {} as any };
const DAY = '2026-12-15';
const CONNECTED = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;

const linked = (symbol: string, contract: number, quantity: number, overrides: FakeRow = {}) =>
  row({
    id: `tiger-${symbol.toLowerCase()}`,
    asset: asset({ symbol }),
    quantity,
    avgCostUsd: 40,
    avgCostNative: 40,
    costCurrency: 'USD',
    ibkrContractId: contract,
    ibkrSyncedAt: LAST_TIGER_SYNC,
    ...overrides,
  });
const tigerRows = () => [linked('ALFA', 7001, 12), linked('BRVO', 7002, 5), tigerCashRow()];
const ok = (snapshot: BrokerSnapshot = tigerSnapshot()) => ({
  result: 'ok',
  snapshot,
  connectedAt: CONNECTED,
});

/** Runs Tiger and answers the outcome recorded for the day. */
async function run(connector: 'tiger-oauth' | 'ibkr-flex' = 'tiger-oauth') {
  const answer = await runAutoSync(SYNC_USER, connector, DAY, DEPS);
  return { answer, recorded: state.finish.mock.calls[0]?.[3] };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SYNC_NOW);
  state.tx = fakeSyncTx(tigerRows());
  state.fetchTiger.mockResolvedValue(ok());
  state.held.mockResolvedValue(true);
  state.claim.mockResolvedValue('auto-1');
  state.admin.mockReturnValue(true);
  state.loginStatus.mockReturnValue(null);
  state.loginStarting.mockReturnValue(false);
});

describe('routine runs save by themselves', () => {
  it('saves new costs and cash on linked rows, then verifies the save', async () => {
    const { answer, recorded } = await run();
    expect(answer).toEqual({ result: 'synced', syncRunId: 'run-1' });
    expect(recorded).toEqual(answer);
    expect(state.finish).toHaveBeenCalledWith('auto-1', SYNC_USER, 'tiger-oauth', answer);
    expect(state.tx.positions[0]).toMatchObject({ avgCostNative: 41.5 });
    expect(state.tx.positions[2]).toMatchObject({ quantity: 321.5 });
    expect(state.held).toHaveBeenCalledWith(state.tx, SYNC_USER, CONNECTED, '0001');
  });

  it('records a read with no change as no-change, and saves it so the sync time moves', async () => {
    state.tx = fakeSyncTx(tigerRows());
    await run();
    vi.clearAllMocks();
    state.claim.mockResolvedValue('auto-2');
    state.admin.mockReturnValue(true);
    state.held.mockResolvedValue(true);
    const later = tigerSnapshot({
      readStartedAt: new Date(SYNC_NOW.getTime() + HOUR).toISOString(),
      asOf: new Date(SYNC_NOW.getTime() + HOUR + 5_000).toISOString(),
    });
    state.fetchTiger.mockResolvedValue(ok(later));
    const { answer } = await run();
    expect(answer).toEqual({ result: 'no-change', syncRunId: 'run-2' });
  });

  it('answers the same read again as nothing new', async () => {
    await run();
    state.finish.mockClear();
    const { answer } = await run();
    expect(answer).toEqual({ result: 'no-change', reason: 'already-saved' });
    expect(state.tx.runs).toHaveLength(1);
  });

  it('keeps the IBKR statement costs current from each Flex report', async () => {
    const close = new Date('2026-12-15T04:59:59.000Z');
    const report: BrokerSnapshot = {
      ...tigerSnapshot(),
      source: 'ibkr-flex',
      storageLocation: 'IBKR',
      readStartedAt: close.toISOString(),
      asOf: close.toISOString(),
    };
    const ibkr = (r: FakeRow) => ({ ...r, storageLocation: 'IBKR' });
    state.tx = fakeSyncTx(tigerRows().map(ibkr));
    state.fetchFlex.mockResolvedValue(ok(report));
    const { answer } = await run('ibkr-flex');
    expect(answer).toMatchObject({ result: 'synced' });
    expect(state.saveCosts).toHaveBeenCalledWith(SYNC_USER, report, CONNECTED);
    expect(state.fetchTiger).not.toHaveBeenCalled();
  });
});

describe('anything else saves nothing', () => {
  async function savesNothing(expected: object) {
    const before = structuredClone(state.tx.positions);
    const { answer, recorded } = await run();
    expect(answer).toEqual(expected);
    expect(recorded).toEqual(expected);
    expect(state.tx.positions).toEqual(before);
    expect(state.tx.runs).toHaveLength(0);
  }

  it('a row the sync would link for the first time', async () => {
    state.tx = fakeSyncTx([handEntered('ALFA', 12, 40), linked('BRVO', 7002, 5), tigerCashRow()]);
    await savesNothing({ result: 'needs-review', reason: 'new-link' });
  });

  it('a broker holding with no matching row', async () => {
    state.tx = fakeSyncTx([linked('ALFA', 7001, 12), tigerCashRow()]);
    await savesNothing({ result: 'needs-review', reason: 'refused' });
  });

  it('a missing cash row', async () => {
    state.tx = fakeSyncTx([linked('ALFA', 7001, 12), linked('BRVO', 7002, 5)]);
    await savesNothing({ result: 'needs-review', reason: 'refused' });
  });

  it('a quantity change with no trade behind it', async () => {
    state.tx = fakeSyncTx([linked('ALFA', 7001, 9), linked('BRVO', 7002, 5), tigerCashRow()]);
    await savesNothing({ result: 'needs-review', reason: 'unexplained-quantity' });
  });

  it('a read older than a saved sync is nothing new, not a failure', async () => {
    const newer = new Date(SYNC_NOW.getTime() + HOUR);
    state.tx = fakeSyncTx([
      linked('ALFA', 7001, 12, { ibkrSyncedAt: newer }),
      linked('BRVO', 7002, 5),
      tigerCashRow(),
    ]);
    await savesNothing({ result: 'no-change', reason: 'stale' });
  });

  it('a connection that ended before the save', async () => {
    state.held.mockResolvedValue(false);
    await savesNothing({ result: 'failed', reason: 'disconnected' });
  });

  it.each([
    ['token-expired', 'reconnect'],
    ['login-expired', 'reconnect'],
    ['account', 'reconnect'],
    ['rate-limited', 'failed'],
    ['unavailable', 'failed'],
  ])('a failed read: %s is %s', async (code, result) => {
    state.fetchTiger.mockResolvedValue({ result: code });
    await savesNothing({ result, reason: code });
  });

  it('no saved connection', async () => {
    state.fetchTiger.mockResolvedValue(null);
    await savesNothing({ result: 'reconnect', reason: 'not-connected' });
  });

  it('a read that names no account', async () => {
    state.fetchTiger.mockResolvedValue(ok(tigerSnapshot({ accountRef: undefined })));
    await savesNothing({ result: 'failed', reason: 'rejected' });
  });

  it('an unexpected error, logged by class name only', async () => {
    state.fetchTiger.mockRejectedValue(new Error('reply fake-account-canary 0001'));
    await savesNothing({ result: 'failed', reason: 'error' });
    expect(inspect(state.logger.error.mock.calls)).not.toContain('canary');
    expect(inspect(state.logger.info.mock.calls)).not.toMatch(/canary|ALFA|321/);
  });
});

describe('who runs, and when', () => {
  it('skips a user who is not an admin for Tiger, with no claim and no read', async () => {
    state.admin.mockReturnValue(false);
    await expect(runAutoSync(SYNC_USER, 'tiger-oauth', DAY, DEPS)).resolves.toBe('blocked');
    expect(state.claim).not.toHaveBeenCalled();
    expect(state.fetchTiger).not.toHaveBeenCalled();
  });

  it('runs IBKR Flex for any connected user', () => {
    state.admin.mockReturnValue(false);
    expect(autoSyncBlocked(SYNC_USER, 'ibkr-flex', DEPS)).toBeNull();
  });

  it('waits while a Tiger login is in progress, or when Tiger is not set up', () => {
    state.loginStatus.mockReturnValue({ state: 'pending' });
    expect(autoSyncBlocked(SYNC_USER, 'tiger-oauth', DEPS)).toBe('login');
    state.loginStatus.mockReturnValue(null);
    expect(autoSyncBlocked(SYNC_USER, 'tiger-oauth', { ...DEPS, tiger: null })).toBe(
      'not-available'
    );
  });

  it('runs a day once: a second instance finds the claim taken', async () => {
    state.claim.mockResolvedValue(null);
    await expect(runAutoSync(SYNC_USER, 'tiger-oauth', DAY, DEPS)).resolves.toBe('claimed');
    expect(state.fetchTiger).not.toHaveBeenCalled();
    expect(state.finish).not.toHaveBeenCalled();
  });
});
