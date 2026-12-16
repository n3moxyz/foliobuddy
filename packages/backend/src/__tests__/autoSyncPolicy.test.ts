// The routine / needs-review boundary of the automatic broker sync, on real reconcile
// previews. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import {
  LAST_TIGER_SYNC,
  asset,
  fakeSyncTx,
  handEntered,
  row,
  tigerCashRow,
  tigerSnapshot,
  type FakeRow,
} from './helpers/tigerSync.js';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { reconcileIbkrInTransaction } = await import('../services/ibkrSyncService.js');
const { classifyAutoSync, needsReconnect } = await import('../services/brokers/autoSyncPolicy.js');

const HOUR = 3_600_000;

/** A holding an earlier sync linked to its Tiger contract. */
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
const syncedCash = () => tigerCashRow({ quantity: 300, ibkrSyncedAt: LAST_TIGER_SYNC });
const execution = (symbol: string, side: 'BUY' | 'SELL', quantity: number, at: Date) => ({
  id: `t-${symbol}-${side}-${at.getTime()}`,
  symbol,
  currency: 'USD',
  side,
  quantity,
  date: at.toISOString(),
});

async function decide(rows: FakeRow[], snapshot: BrokerSnapshot = tigerSnapshot()) {
  const tx = fakeSyncTx(rows);
  const preview = await reconcileIbkrInTransaction(tx as never, 'user-1', {
    kind: 'sync',
    cashPositionId: 'tiger-cash',
    snapshot,
    storageLocation: snapshot.storageLocation,
  });
  if (!('state' in preview) || !preview.state) throw new Error('expected a preview');
  return classifyAutoSync(snapshot, preview);
}

describe('routine changes: saved without a review', () => {
  it('saves new average costs and cash on rows an earlier sync linked', async () => {
    const rows = [linked('ALFA', 7001, 12), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: true });
  });

  it('saves a quantity change that the broker’s trades since the last sync explain', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({
      executions: [execution('ALFA', 'BUY', 3, after), execution('ALFA', 'SELL', 1, after)],
    });
    const rows = [linked('ALFA', 7001, 10), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: true });
  });
});

describe('needs review: nothing is saved', () => {
  it('a row the sync would link to its broker contract for the first time', async () => {
    const rows = [handEntered('ALFA', 12, 40), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: false, reason: 'new-link' });
  });

  it('a holding that would close, even with complete sale evidence', async () => {
    const sold = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const base = tigerSnapshot();
    const snapshot = tigerSnapshot({
      holdings: [base.holdings[0]],
      executions: [execution('BRVO', 'SELL', 5, sold)],
    });
    const rows = [linked('ALFA', 7001, 12), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: false, reason: 'closes' });
  });

  it('a quantity change with no trade behind it, such as a split', async () => {
    const rows = [linked('ALFA', 7001, 6), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({
      routine: false,
      reason: 'unexplained-quantity',
    });
  });

  it('a trade that explains only part of the change', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({ executions: [execution('ALFA', 'BUY', 1, after)] });
    const rows = [linked('ALFA', 7001, 10), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toMatchObject({ routine: false });
  });

  it('a trade from before the last sync, already counted then', async () => {
    const before = new Date(LAST_TIGER_SYNC.getTime() - HOUR);
    const snapshot = tigerSnapshot({ executions: [execution('ALFA', 'BUY', 2, before)] });
    const rows = [linked('ALFA', 7001, 10), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toMatchObject({ routine: false });
  });

  it('a change when the trade list no longer reaches back to the last sync', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({
      executions: [execution('ALFA', 'BUY', 2, after)],
      executionsFrom: new Date(LAST_TIGER_SYNC.getTime() + 60_000).toISOString(),
    });
    const rows = [linked('ALFA', 7001, 10), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({
      routine: false,
      reason: 'unexplained-quantity',
    });
  });
});

describe('a Flex report', () => {
  const close = new Date('2026-12-15T04:59:59.000Z');
  const lastClose = new Date(close.getTime() - 24 * HOUR);
  const ibkr = (overrides: FakeRow) => row({ ...overrides, storageLocation: 'IBKR' });
  const rows = (quantity: number) => [
    ibkr({ ...linked('ALFA', 7001, quantity), id: 'ibkr-alfa', ibkrSyncedAt: lastClose }),
    ibkr({ ...tigerCashRow(), id: 'tiger-cash', ibkrSyncedAt: lastClose }),
  ];
  const report = (executions: BrokerSnapshot['executions']): BrokerSnapshot => {
    const base = tigerSnapshot();
    return {
      ...base,
      source: 'ibkr-flex',
      storageLocation: 'IBKR',
      readStartedAt: close.toISOString(),
      asOf: close.toISOString(),
      holdings: [{ ...base.holdings[0], quantity: 12 }],
      executions,
      executionsFrom: new Date(close.getTime() - 365 * 24 * HOUR).toISOString(),
    };
  };

  it('counts a late Asian fill dated after the last report’s close', async () => {
    // Executed 2 hours before the last close, dated on the next trade date by IBKR.
    const late = new Date(lastClose.getTime() - 2 * HOUR);
    const decision = await decide(rows(10), report([execution('ALFA', 'BUY', 2, late)]));
    expect(decision).toEqual({ routine: true });
  });

  it('still asks for a review when no window explains the change', async () => {
    const decision = await decide(rows(9), report([]));
    expect(decision).toEqual({ routine: false, reason: 'unexplained-quantity' });
  });
});

describe('connection results', () => {
  it('sends the owner to Settings only for problems the owner fixes there', () => {
    for (const result of ['token-expired', 'token-invalid', 'login-expired', 'not-read-only'])
      expect(needsReconnect(result as never)).toBe(true);
    for (const result of ['rate-limited', 'unavailable', 'unsupported', 'error', 'changed'])
      expect(needsReconnect(result as never)).toBe(false);
  });
});
