/**
 * An in-memory store for the Tiger sync tests, and a SYNTHETIC Tiger snapshot. Every
 * ticker, contract id, quantity, price and balance here is made up. The repo is public.
 */
import { Prisma } from '@prisma/client';
import { vi } from 'vitest';
import type { BrokerSnapshot } from '../../services/brokers/snapshot.js';

export const SYNC_NOW = new Date('2026-12-15T03:00:00.000Z');
export const SYNC_USER = 'user-1';
export const LAST_TIGER_SYNC = new Date('2026-12-14T03:00:00.000Z');

export type FakeRow = Record<string, any>;

export function asset(overrides: FakeRow) {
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

export function row(overrides: FakeRow): FakeRow {
  return {
    userId: SYNC_USER,
    assetId: overrides.asset.id,
    quantity: 0,
    avgCostUsd: 0,
    avgCostNative: null,
    costCurrency: null,
    ibkrContractId: null,
    ibkrSyncedAt: null,
    ibkrCash: null,
    storageType: 'BROKERAGE',
    storageLocation: 'Tiger',
    custodyOf: null,
    notes: null,
    history: [],
    ...overrides,
  };
}

const usd = () =>
  asset({
    symbol: 'USD',
    category: 'CASH',
    priceProvider: 'manual',
    providerAssetId: null,
    currentPriceUsd: 1,
  });

export const tigerCashRow = (overrides: FakeRow = {}) =>
  row({ id: 'tiger-cash', asset: usd(), quantity: 0, avgCostUsd: 1, ...overrides });

/** A holding the owner typed in by hand: no contract id yet. */
export const handEntered = (symbol: string, quantity: number, avgCostUsd: number) =>
  row({ id: `tiger-${symbol.toLowerCase()}`, asset: asset({ symbol }), quantity, avgCostUsd });

/**
 * Rows a Tiger run must never read or write: an IBKR holding with the SAME contract id
 * and ticker, the IBKR cash anchor, another user's Tiger row and a custody row at Tiger.
 */
export function tigerBystanders(): FakeRow[] {
  return [
    row({
      id: 'ibkr-stock',
      asset: asset({ symbol: 'ALFA' }),
      quantity: 3,
      avgCostUsd: 9,
      avgCostNative: 9,
      costCurrency: 'USD',
      ibkrContractId: 7001,
      ibkrSyncedAt: LAST_TIGER_SYNC,
      storageLocation: 'IBKR',
    }),
    row({
      id: 'ibkr-cash',
      asset: usd(),
      quantity: 500,
      avgCostUsd: 1,
      storageLocation: 'IBKR',
    }),
    row({ id: 'other-user', userId: 'user-2', asset: asset({ symbol: 'ALFA' }), quantity: 8 }),
    row({ id: 'custody', asset: asset({ symbol: 'ALFA' }), quantity: 4, custodyOf: 'Friend' }),
    row({
      id: 'no-location',
      asset: asset({ symbol: 'ALFA' }),
      quantity: 2,
      storageLocation: null,
    }),
  ];
}

/** Two US stocks and USD cash, as the Tiger connector would produce them. */
export function tigerSnapshot(overrides: Partial<BrokerSnapshot> = {}): BrokerSnapshot {
  return {
    version: 1,
    source: 'tiger-oauth',
    storageLocation: 'Tiger',
    readStartedAt: new Date(SYNC_NOW.getTime() - 20_000).toISOString(),
    asOf: new Date(SYNC_NOW.getTime() - 5_000).toISOString(),
    holdings: [
      {
        instrumentId: 7001,
        yahooSymbol: 'ALFA',
        currency: 'USD',
        quantity: 12,
        avgCostNative: 41.5,
        assetClass: 'STK',
      },
      {
        instrumentId: 7002,
        yahooSymbol: 'BRVO',
        currency: 'USD',
        quantity: 5,
        avgCostNative: 20.25,
        assetClass: 'STK',
      },
    ],
    cash: {
      baseCurrency: 'USD',
      baseCash: 321.5,
      baseToUsd: 1,
      netCashUsd: 321.5,
      balances: [{ currency: 'USD', cashBalance: 321.5, fxRateToUsd: 1 }],
    },
    executions: [],
    executionsFrom: new Date(SYNC_NOW.getTime() - 90 * 86_400_000).toISOString(),
    accountRef: '0001',
    ...overrides,
  };
}

/** The transaction client the sync pipeline uses, over plain arrays. */
export function fakeSyncTx(positions: FakeRow[], runs: FakeRow[] = []) {
  const costChanges: FakeRow[] = [];
  const queries: FakeRow[] = [];
  // `custodyOf: { not: null }` selects the rows held for others. A query that names no
  // storage type reads every type.
  const custodyMatches = (value: unknown, where: unknown) =>
    where && typeof where === 'object' && 'not' in where && where.not === null
      ? value != null
      : value === where;
  const matches = (p: FakeRow, where: FakeRow) =>
    p.userId === where.userId &&
    (where.storageType === undefined || p.storageType === where.storageType) &&
    p.storageLocation === where.storageLocation &&
    custodyMatches(p.custodyOf, where.custodyOf) &&
    (!where.asset || p.asset.category === where.asset.category);
  const runMatches = (r: FakeRow, where: FakeRow) =>
    (where.id === undefined || r.id === where.id) &&
    r.userId === where.userId &&
    (where.storageLocation === undefined || r.storageLocation === where.storageLocation);
  return {
    positions,
    runs,
    costChanges,
    /** Every position `where` clause the pipeline sent. */
    queries,
    brokerStatementCost: { findFirst: vi.fn(), findMany: vi.fn() },
    positionCostChange: {
      createMany: vi.fn(async ({ data }: any) => {
        costChanges.push(...structuredClone(data));
        return { count: data.length };
      }),
    },
    ibkrSyncRun: {
      // With `orderBy`, the newest run: runs are kept in the order they were created.
      findFirst: vi.fn(async ({ where, orderBy }: any) => {
        const found = runs.filter((r) => runMatches(r, where));
        return (orderBy ? found[found.length - 1] : found[0]) ?? null;
      }),
      findMany: vi.fn(async ({ where }: any) =>
        runs.filter((r) => r.userId === where.userId && r.storageLocation === where.storageLocation)
      ),
      update: vi.fn(async ({ where, data }: any) => {
        const run = runs.find((r) => runMatches(r, where));
        Object.assign(run!, data);
        return run;
      }),
      findUnique: vi.fn(async ({ where }: any) => {
        const key = where.userId_captureHash;
        return (
          runs.find((r) => r.userId === key.userId && r.captureHash === key.captureHash) ?? null
        );
      }),
      create: vi.fn(async ({ data }: any) => {
        // The database default for a run that names no location.
        const run = {
          id: `run-${runs.length + 1}`,
          restoredAt: null,
          storageLocation: 'IBKR',
          ...structuredClone(data),
        };
        runs.push(run);
        return run;
      }),
    },
    position: {
      findMany: vi.fn(async ({ where }: any) => {
        queries.push(where);
        return structuredClone(
          positions.filter((p) => matches(p, where)).sort((a, b) => a.id.localeCompare(b.id))
        );
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const target = positions.find((p) => p.id === where.id && p.userId === where.userId);
        if (!target) throw new Error('update outside the fake store');
        const next = { ...data };
        if (next.ibkrCash === Prisma.DbNull) next.ibkrCash = null;
        Object.assign(target, next);
        return target;
      }),
      create: vi.fn(async ({ data }: any) => {
        const created = row({ id: `created-${positions.length + 1}`, asset: usd(), ...data });
        positions.push(created);
        return created;
      }),
    },
    asset: {
      findMany: vi.fn(async () => [usd()]),
      create: vi.fn(async ({ data }: any) => ({ id: 'asset-new', ...data })),
    },
    fxRate: { findMany: vi.fn(async () => []) },
  };
}
