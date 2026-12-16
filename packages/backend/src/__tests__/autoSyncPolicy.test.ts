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
const { classifyAutoSync, needsReconnect, COST_JUMP_LIMIT } =
  await import('../services/brokers/autoSyncPolicy.js');
type Facts = Parameters<typeof classifyAutoSync>[2];

/** The rows equal the newest sync run, and no one holds shares for others at the broker. */
const CURRENT: Facts = { latest: 'current', custodyAssetIds: new Set() };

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
/** BRVO at a cost near the snapshot's 20.25, so only the tested change matters. */
const brvo = (overrides: FakeRow = {}) =>
  linked('BRVO', 7002, 5, { avgCostUsd: 20, avgCostNative: 20, ...overrides });
const syncedCash = () => tigerCashRow({ quantity: 300, ibkrSyncedAt: LAST_TIGER_SYNC });
const execution = (symbol: string, side: 'BUY' | 'SELL', quantity: number, at: Date) => ({
  id: `t-${symbol}-${side}-${at.getTime()}`,
  symbol,
  currency: 'USD',
  side,
  quantity,
  date: at.toISOString(),
});

async function decide(
  rows: FakeRow[],
  snapshot: BrokerSnapshot = tigerSnapshot(),
  facts: Facts = CURRENT
) {
  const tx = fakeSyncTx(rows);
  // A current USD/JPY rate, for the Tokyo holding's native cost.
  tx.fxRate.findMany.mockResolvedValue([
    { toCcy: 'JPY', rate: 150, timestamp: new Date() },
  ] as never);
  const preview = await reconcileIbkrInTransaction(tx as never, 'user-1', {
    kind: 'sync',
    cashPositionId: 'tiger-cash',
    snapshot,
    storageLocation: snapshot.storageLocation,
  });
  if (!('state' in preview) || !preview.state) throw new Error('expected a preview');
  return classifyAutoSync(snapshot, preview, facts);
}

describe('routine changes: saved without a review', () => {
  it('saves new average costs and cash on rows an earlier sync linked', async () => {
    const rows = [linked('ALFA', 7001, 12), brvo(), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: true });
  });

  it('saves a quantity change that the broker’s trades since the last sync explain', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({
      executions: [execution('ALFA', 'BUY', 3, after), execution('ALFA', 'SELL', 1, after)],
    });
    const rows = [linked('ALFA', 7001, 10), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: true });
  });
});

describe('needs review: nothing is saved', () => {
  it('a row the sync would link to its broker contract for the first time', async () => {
    const rows = [handEntered('ALFA', 12, 40), brvo(), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: false, reason: 'new-link' });
  });

  it('a holding that would close, even with complete sale evidence', async () => {
    const sold = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const base = tigerSnapshot();
    const snapshot = tigerSnapshot({
      holdings: [base.holdings[0]],
      executions: [execution('BRVO', 'SELL', 5, sold)],
    });
    const rows = [linked('ALFA', 7001, 12), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: false, reason: 'closes' });
  });

  it('a quantity change with no trade behind it, such as a split', async () => {
    const rows = [linked('ALFA', 7001, 6), brvo(), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({
      routine: false,
      reason: 'unexplained-quantity',
    });
  });

  it('a trade that explains only part of the change', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({ executions: [execution('ALFA', 'BUY', 1, after)] });
    const rows = [linked('ALFA', 7001, 10), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toMatchObject({ routine: false });
  });

  it('a trade from before the last sync, already counted then', async () => {
    const before = new Date(LAST_TIGER_SYNC.getTime() - HOUR);
    const snapshot = tigerSnapshot({ executions: [execution('ALFA', 'BUY', 2, before)] });
    const rows = [linked('ALFA', 7001, 10), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toMatchObject({ routine: false });
  });

  it('a change when the trade list no longer reaches back to the last sync', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({
      executions: [execution('ALFA', 'BUY', 2, after)],
      executionsFrom: new Date(LAST_TIGER_SYNC.getTime() + 60_000).toISOString(),
    });
    const rows = [linked('ALFA', 7001, 10), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({
      routine: false,
      reason: 'unexplained-quantity',
    });
  });
});

describe('owner edits, undos and the first sync', () => {
  const rows = () => [linked('ALFA', 7001, 12), brvo(), syncedCash()];

  it('the rows changed after the newest sync run, or that run was undone', async () => {
    const edited: Facts = { latest: 'edited', custodyAssetIds: new Set() };
    await expect(decide(rows(), tigerSnapshot(), edited)).resolves.toEqual({
      routine: false,
      reason: 'edited',
    });
  });

  it('no sync run exists at the broker yet: the first save is reviewed', async () => {
    const none: Facts = { latest: 'none', custodyAssetIds: new Set() };
    await expect(decide(rows(), tigerSnapshot(), none)).resolves.toEqual({
      routine: false,
      reason: 'new-link',
    });
  });
});

describe('shares held for others at the same broker', () => {
  const custody: Facts = { latest: 'current', custodyAssetIds: new Set(['asset-ALFA']) };

  it('a quantity change on an asset that also has a "Held for Others" row', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({ executions: [execution('ALFA', 'BUY', 2, after)] });
    const rows = [linked('ALFA', 7001, 10), brvo(), syncedCash()];
    await expect(decide(rows, snapshot, custody)).resolves.toEqual({
      routine: false,
      reason: 'custody',
    });
  });

  it('a cost-only change on that asset is still routine', async () => {
    const rows = [linked('ALFA', 7001, 12), brvo(), syncedCash()];
    await expect(decide(rows, tigerSnapshot(), custody)).resolves.toEqual({ routine: true });
  });
});

describe('the average cost bound', () => {
  it(`a cost move above ${COST_JUMP_LIMIT * 100}% with no trade since the last sync`, async () => {
    // BRVO 40 → 20.25: about -49%.
    const rows = [linked('ALFA', 7001, 12), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: false, reason: 'cost-jump' });
  });

  it('a cost move just inside the bound is routine', async () => {
    // ALFA 38 → 41.5: about +9.2%.
    const rows = [linked('ALFA', 7001, 12, { avgCostNative: 38 }), brvo(), syncedCash()];
    await expect(decide(rows)).resolves.toEqual({ routine: true });
  });

  it('a large cost move with a trade behind it is routine', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const snapshot = tigerSnapshot({
      executions: [execution('BRVO', 'BUY', 2, after), execution('BRVO', 'SELL', 2, after)],
    });
    const rows = [linked('ALFA', 7001, 12), linked('BRVO', 7002, 5), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: true });
  });

  it('a cost that becomes zero, even with a trade behind it', async () => {
    const after = new Date(LAST_TIGER_SYNC.getTime() + HOUR);
    const base = tigerSnapshot();
    const snapshot = tigerSnapshot({
      holdings: [{ ...base.holdings[0], avgCostNative: 0 }, base.holdings[1]],
      executions: [execution('ALFA', 'BUY', 2, after), execution('ALFA', 'SELL', 2, after)],
    });
    const rows = [linked('ALFA', 7001, 12), brvo(), syncedCash()];
    await expect(decide(rows, snapshot)).resolves.toEqual({ routine: false, reason: 'cost-jump' });
  });
});

describe('a Flex report', () => {
  const close = new Date('2026-12-15T04:59:59.000Z');
  const lastClose = new Date(close.getTime() - 24 * HOUR);
  const ibkr = (overrides: FakeRow) => row({ ...overrides, storageLocation: 'IBKR' });
  const cash = () => ibkr({ ...tigerCashRow(), id: 'tiger-cash', ibkrSyncedAt: lastClose });
  const usdRows = (quantity: number) => [
    ibkr({ ...linked('ALFA', 7001, quantity), id: 'ibkr-alfa', ibkrSyncedAt: lastClose }),
    cash(),
  ];
  /** A Tokyo holding: its venue opens before midnight US/Eastern. */
  const tokyo = asset({ symbol: '7777.T', nativeCurrency: 'JPY' });
  const jpyRows = (quantity: number) => [
    ibkr({
      ...linked('7777.T', 7101, quantity, { asset: tokyo, assetId: tokyo.id }),
      id: 'ibkr-tokyo',
      avgCostNative: 2500,
      costCurrency: 'JPY',
      ibkrSyncedAt: lastClose,
    }),
    cash(),
  ];
  const report = (
    executions: BrokerSnapshot['executions'],
    holding: Partial<BrokerSnapshot['holdings'][number]> = {}
  ): BrokerSnapshot => {
    const base = tigerSnapshot();
    return {
      ...base,
      source: 'ibkr-flex',
      storageLocation: 'IBKR',
      readStartedAt: close.toISOString(),
      asOf: close.toISOString(),
      holdings: [{ ...base.holdings[0], quantity: 12, ...holding }],
      executions,
      executionsFrom: new Date(close.getTime() - 365 * 24 * HOUR).toISOString(),
    };
  };
  const jpyHolding = {
    instrumentId: 7101,
    yahooSymbol: '7777.T',
    currency: 'JPY',
    avgCostNative: 2500,
  };
  const jpyFill = (quantity: number, at: Date) => ({
    ...execution('7777', 'BUY', quantity, at),
    currency: 'JPY',
  });

  it('counts a Tokyo fill dated after the last report’s close', async () => {
    // Executed 2 hours before the last close, dated on the next trade date by IBKR.
    const late = new Date(lastClose.getTime() - 2 * HOUR);
    const decision = await decide(jpyRows(10), report([jpyFill(2, late)], jpyHolding));
    expect(decision).toEqual({ routine: true });
  });

  it('does not count a US fill from before the last close: that report already had it', async () => {
    const early = new Date(lastClose.getTime() - 2 * HOUR);
    const decision = await decide(usdRows(10), report([execution('ALFA', 'BUY', 2, early)]));
    expect(decision).toEqual({ routine: false, reason: 'unexplained-quantity' });
  });

  it('still counts a US fill after the last close', async () => {
    const after = new Date(lastClose.getTime() + 2 * HOUR);
    const decision = await decide(usdRows(10), report([execution('ALFA', 'BUY', 2, after)]));
    expect(decision).toEqual({ routine: true });
  });

  it('still asks for a review when no window explains the change', async () => {
    const decision = await decide(usdRows(9), report([]));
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
