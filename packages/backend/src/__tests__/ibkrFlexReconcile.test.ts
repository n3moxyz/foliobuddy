// A Flex report through the IBKR reconcile (Phase 2 step 4): statement costs, the stale
// window before the report's close, and the stale refusal class. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { asset, fakeSyncTx, row, tigerSnapshot, type FakeRow } from './helpers/tigerSync.js';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { reconcileIbkrInTransaction, StaleBrokerReadError, staleMarginMs } =
  await import('../services/ibkrSyncService.js');

/** 23:59:59 US/Eastern on the report's toDate, as the Flex connector dates it. */
const CLOSE = new Date('2026-12-15T04:59:59.000Z');
const HOUR = 3_600_000;

function ibkrRow(overrides: FakeRow) {
  return row({ storageLocation: 'IBKR', ...overrides });
}
const cash = (overrides: FakeRow = {}) =>
  ibkrRow({
    id: 'ibkr-cash',
    asset: asset({
      symbol: 'USD',
      category: 'CASH',
      priceProvider: 'manual',
      providerAssetId: null,
      currentPriceUsd: 1,
    }),
    quantity: 100,
    avgCostUsd: 1,
    ...overrides,
  });
const linked = (syncedAt: Date, overrides: FakeRow = {}) =>
  ibkrRow({
    id: 'ibkr-alfa',
    asset: asset({ symbol: 'ALFA' }),
    quantity: 12,
    avgCostUsd: 40,
    avgCostNative: 40,
    costCurrency: 'USD',
    ibkrContractId: 7001,
    ibkrSyncedAt: syncedAt,
    ...overrides,
  });

function flexReport(overrides: Partial<BrokerSnapshot> = {}): BrokerSnapshot {
  const base = tigerSnapshot();
  return {
    ...base,
    source: 'ibkr-flex',
    storageLocation: 'IBKR',
    readStartedAt: CLOSE.toISOString(),
    asOf: CLOSE.toISOString(),
    holdings: [{ ...base.holdings[0], quantity: 12, avgCostNative: 39.5 }],
    executionsFrom: new Date(CLOSE.getTime() - 365 * 24 * HOUR).toISOString(),
    ...overrides,
  };
}

function sync(tx: ReturnType<typeof fakeSyncTx>, snapshot: BrokerSnapshot, expectedState?: string) {
  return reconcileIbkrInTransaction(tx as never, 'user-1', {
    kind: 'sync',
    cashPositionId: 'ibkr-cash',
    snapshot,
    storageLocation: 'IBKR',
    expectedState,
  });
}

describe('a Flex report through the reconcile', () => {
  it('takes the report cost and notes it as the statement cost at the close', async () => {
    const tx = fakeSyncTx([linked(new Date(CLOSE.getTime() - 24 * HOUR)), cash()]);
    const preview = await sync(tx, flexReport());
    expect(preview.applied).toBe(false);
    const applied = await sync(tx, flexReport(), (preview as { state: string }).state);
    expect(applied.applied).toBe(true);
    expect(tx.positions[0]).toMatchObject({ avgCostNative: 39.5, ibkrSyncedAt: CLOSE });
    expect(tx.costChanges).toEqual([
      expect.objectContaining({
        positionId: 'ibkr-alfa',
        previousAvgCostNative: 40,
        avgCostNative: 39.5,
        source: 'statement',
        statementAsOf: CLOSE,
      }),
    ]);
  });

  it('is stale when a sync saved in the hours before its close, so it never overwrites it', async () => {
    const recent = new Date(CLOSE.getTime() - 4 * HOUR);
    const tx = fakeSyncTx([linked(recent), cash()]);
    const error = await sync(tx, flexReport()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StaleBrokerReadError);
    expect((error as { statusCode: number }).statusCode).toBe(409);
    expect((error as Error).message).toBe(
      'A newer IBKR sync or cash edit was saved after this capture started; read IBKR again'
    );
  });

  it('is stale after a manual cash edit in that window too', async () => {
    const edit = { capturedAt: new Date(CLOSE.getTime() - 2 * HOUR).toISOString() };
    const tx = fakeSyncTx([
      linked(new Date(CLOSE.getTime() - 24 * HOUR)),
      cash({ ibkrCash: edit }),
    ]);
    await expect(sync(tx, flexReport())).rejects.toBeInstanceOf(StaleBrokerReadError);
  });

  it('accepts a sync saved before that window', async () => {
    const older = new Date(CLOSE.getTime() - 6 * HOUR);
    const tx = fakeSyncTx([linked(older), cash()]);
    await expect(sync(tx, flexReport())).resolves.toMatchObject({ applied: false });
  });

  it('keeps the window for Flex only: a Tiger read starts it at the read', () => {
    expect(staleMarginMs(flexReport())).toBe(5 * HOUR + 120_000);
    expect(staleMarginMs(tigerSnapshot())).toBe(0);
  });

  it('refuses a report that was saved and then undone, as stale', async () => {
    const tx = fakeSyncTx([linked(new Date(CLOSE.getTime() - 24 * HOUR)), cash()]);
    const preview = await sync(tx, flexReport());
    const applied = await sync(tx, flexReport(), (preview as { state: string }).state);
    tx.runs[0].restoredAt = new Date();
    await expect(sync(tx, flexReport())).rejects.toBeInstanceOf(StaleBrokerReadError);
    expect(applied.applied).toBe(true);
  });

  it('answers the same report again as already saved, without a second run', async () => {
    const tx = fakeSyncTx([linked(new Date(CLOSE.getTime() - 24 * HOUR)), cash()]);
    const preview = await sync(tx, flexReport());
    await sync(tx, flexReport(), (preview as { state: string }).state);
    await expect(sync(tx, flexReport())).resolves.toMatchObject({
      applied: true,
      unchanged: true,
    });
    expect(tx.runs).toHaveLength(1);
  });
});
