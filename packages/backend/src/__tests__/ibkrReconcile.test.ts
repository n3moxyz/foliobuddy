// Characterization tests for the IBKR reconciliation. They pin today's exact output so a
// refactor (for example, feeding reconciliation from a shared broker snapshot) can prove
// it changes nothing. The digests cover the whole result: patches, checkpoints, review,
// cash and backup.
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fictionalIbkrCapture } from './helpers/ibkr.js';
import type { IbkrCapture } from '../services/ibkrCapture.js';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { reconcileIbkrInTransaction } = await import('../services/ibkrSyncService.js');

const NOW = new Date('2026-11-20T03:00:00.000Z');
const USER = 'user-1';
const LAST_SYNC = new Date('2026-11-19T03:00:00.000Z');

type FakeRow = Record<string, any>;
type FakeRun = Record<string, any>;

function asset(overrides: FakeRow) {
  return {
    id: 'asset-' + overrides.symbol,
    name: overrides.symbol,
    category: 'EQUITY',
    nativeCurrency: 'USD',
    priceProvider: 'yahoo',
    providerAssetId: overrides.symbol,
    currentPriceUsd: 50,
    ...overrides,
  };
}

function row(overrides: FakeRow): FakeRow {
  const a = overrides.asset;
  return {
    userId: USER,
    assetId: a.id,
    quantity: 0,
    avgCostUsd: 0,
    avgCostNative: null,
    costCurrency: null,
    ibkrContractId: null,
    ibkrSyncedAt: null,
    ibkrCash: null,
    storageType: 'BROKERAGE',
    storageLocation: 'IBKR',
    custodyOf: null,
    notes: null,
    currentValueUsd: 0,
    totalCostUsd: 0,
    unrealizedPnlUsd: 0,
    history: [],
    ...overrides,
  };
}

function ibkrCashRow() {
  return row({
    id: 'cash',
    asset: asset({
      symbol: 'USD',
      category: 'CASH',
      priceProvider: 'manual',
      providerAssetId: null,
      currentPriceUsd: 1,
    }),
    quantity: 50,
    avgCostUsd: 1,
  });
}

function linkedStock(overrides: FakeRow = {}) {
  return row({
    id: 'test',
    asset: asset({ symbol: 'TEST' }),
    quantity: 10,
    avgCostUsd: 40,
    avgCostNative: 40,
    costCurrency: 'USD',
    ibkrContractId: 101,
    ibkrSyncedAt: LAST_SYNC,
    ...overrides,
  });
}

/** Rows that an IBKR run must never read or write. */
function bystanders() {
  return [
    row({
      id: 'tiger-stock',
      asset: asset({ symbol: 'TIGR' }),
      quantity: 7,
      avgCostUsd: 5,
      storageLocation: 'Tiger',
    }),
    row({ id: 'other-user', userId: 'user-2', asset: asset({ symbol: 'TEST' }), quantity: 3 }),
    row({
      id: 'custody',
      asset: asset({ symbol: 'TEST' }),
      quantity: 4,
      custodyOf: 'Friend',
    }),
  ];
}

function fakeTx(positions: FakeRow[], runs: FakeRun[] = []) {
  const matches = (p: FakeRow, where: FakeRow) =>
    p.userId === where.userId &&
    p.storageType === where.storageType &&
    p.storageLocation === where.storageLocation &&
    p.custodyOf === where.custodyOf;
  return {
    positions,
    runs,
    ibkrSyncRun: {
      findUnique: vi.fn(async ({ where }: any) => {
        const key = where.userId_captureHash;
        return (
          runs.find((r) => r.userId === key.userId && r.captureHash === key.captureHash) ?? null
        );
      }),
      create: vi.fn(async ({ data }: any) => {
        const run = { id: `run-${runs.length + 1}`, restoredAt: null, ...data };
        runs.push(run);
        return run;
      }),
    },
    position: {
      findMany: vi.fn(async ({ where }: any) =>
        structuredClone(
          positions.filter((p) => matches(p, where)).sort((a, b) => a.id.localeCompare(b.id))
        )
      ),
      update: vi.fn(async ({ where, data }: any) => {
        const target = positions.find((p) => p.id === where.id && p.userId === where.userId);
        if (!target) throw new Error('update outside the fake store');
        const next = { ...data };
        if (next.ibkrCash === Prisma.DbNull) next.ibkrCash = null;
        Object.assign(target, next);
        return target;
      }),
    },
    fxRate: {
      findMany: vi.fn(async () => [
        { fromCcy: 'USD', toCcy: 'JPY', rate: 150, timestamp: new Date(NOW.getTime() - 3600000) },
      ]),
    },
  };
}

function digest(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(value, (_key, v) => (v instanceof Date ? v.toISOString() : v)))
    .digest('hex')
    .slice(0, 16);
}

function closedCapture(): IbkrCapture {
  const capture = fictionalIbkrCapture(NOW);
  for (const sample of [capture.first, capture.second]) {
    sample.positions = [{ ...sample.positions[0], position: 0, market_value: 0 }];
    sample.balances = sample.balances.map((b) => ({ ...b, stock_market_value: 0 }));
    sample.summary = { ...sample.summary, gross_position_value: 0, net_liquidation: -200 };
  }
  return capture;
}

const sale = (quantity: number) => ({
  id: 'exec-1',
  symbol: 'TEST',
  currency: 'USD',
  side: 'SELL' as const,
  quantity,
  date: new Date(NOW.getTime() - 3600000).toISOString(),
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('IBKR reconciliation (characterization)', () => {
  it('previews a linked holding and the cash anchor without writing', async () => {
    const tx = fakeTx([ibkrCashRow(), linkedStock(), ...bystanders()]);
    const result = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: fictionalIbkrCapture(NOW),
    });

    expect(result.applied).toBe(false);
    expect(result.review).toEqual([
      expect.objectContaining({ id: 'test', previousQuantity: 10, quantity: 20 }),
      expect.objectContaining({ id: 'cash', cash: true, previousQuantity: 50, quantity: -200 }),
    ]);
    expect(result.review[0]).toMatchObject({ avgCostNative: 41.125, costCurrency: 'USD' });
    expect(tx.position.update).not.toHaveBeenCalled();
    expect(tx.position.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: USER, storageType: 'BROKERAGE', storageLocation: 'IBKR', custodyOf: null },
      })
    );
    expect(digest(result)).toMatchInlineSnapshot(`"d8b085ef381ea30a"`);
  });

  it('applies the preview, records one run, and replays the same capture as unchanged', async () => {
    const positions = [ibkrCashRow(), linkedStock(), ...bystanders()];
    const untouched = structuredClone(positions.slice(2));
    const tx = fakeTx(positions);
    const capture = fictionalIbkrCapture(NOW);
    const preview = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: capture,
    });
    const applied = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: capture,
      expectedState: preview.state,
    });

    expect(applied.applied).toBe(true);
    expect(tx.runs).toHaveLength(1);
    expect(positions.find((p) => p.id === 'test')).toMatchObject({
      quantity: 20,
      avgCostNative: 41.125,
      ibkrContractId: 101,
      ibkrSyncedAt: NOW,
    });
    expect(positions.find((p) => p.id === 'cash')).toMatchObject({ quantity: -200 });
    expect(positions.slice(2)).toEqual(untouched);
    expect(digest({ applied, positions, runs: tx.runs })).toMatchInlineSnapshot(
      `"37983d4168cfa41d"`
    );

    const replay = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: capture,
    });
    expect(replay).toMatchObject({ applied: true, unchanged: true, runId: 'run-1' });
    expect(tx.runs).toHaveLength(1);
  });

  it('links an unlinked holding by its exchange ticker', async () => {
    const tx = fakeTx([
      ibkrCashRow(),
      linkedStock({ ibkrContractId: null, ibkrSyncedAt: null }),
      ...bystanders(),
    ]);
    const result = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: fictionalIbkrCapture(NOW),
    });
    const after = (result.backup as any).after.find((p: FakeRow) => p.id === 'test');
    expect(after).toMatchObject({ ibkrContractId: 101, quantity: 20 });
    expect(digest(result)).toMatchInlineSnapshot(`"a3d1d83dda52fcc9"`);
  });

  it('closes a holding that IBKR reports at zero when sales since the last sync explain it', async () => {
    const capture = { ...closedCapture(), executions: [sale(10)] };
    const tx = fakeTx([ibkrCashRow(), linkedStock(), ...bystanders()]);
    const result = await reconcileIbkrInTransaction(tx as any, USER, {
      kind: 'sync',
      cashPositionId: 'cash',
      input: capture,
    });
    expect(result.review[0]).toMatchObject({ id: 'test', quantity: 0, avgCostNative: 40 });
    expect(digest(result)).toMatchInlineSnapshot(`"96390c3a0cb12266"`);
  });

  it('refuses to close a holding without complete closing-sale evidence', async () => {
    const capture = { ...closedCapture(), executions: [sale(4)] };
    const tx = fakeTx([ibkrCashRow(), linkedStock(), ...bystanders()]);
    await expect(
      reconcileIbkrInTransaction(tx as any, USER, {
        kind: 'sync',
        cashPositionId: 'cash',
        input: capture,
      })
    ).rejects.toThrow('TEST: missing holding needs complete closing-sale evidence');
  });

  it('refuses to close a holding when trade history starts after its last sync', async () => {
    const capture = {
      ...closedCapture(),
      executions: [sale(10)],
      executionsFrom: new Date(LAST_SYNC.getTime() + 60000).toISOString(),
    };
    const tx = fakeTx([ibkrCashRow(), linkedStock(), ...bystanders()]);
    await expect(
      reconcileIbkrInTransaction(tx as any, USER, {
        kind: 'sync',
        cashPositionId: 'cash',
        input: capture,
      })
    ).rejects.toThrow('TEST: available trade history does not cover the prior sync');
  });

  it('refuses a capture that started before a newer saved sync', async () => {
    const tx = fakeTx([
      ibkrCashRow(),
      linkedStock({ ibkrSyncedAt: new Date(NOW.getTime() + 1000) }),
      ...bystanders(),
    ]);
    await expect(
      reconcileIbkrInTransaction(tx as any, USER, {
        kind: 'sync',
        cashPositionId: 'cash',
        input: fictionalIbkrCapture(NOW),
      })
    ).rejects.toThrow('A newer IBKR sync or cash edit was saved after this capture started');
  });
});
