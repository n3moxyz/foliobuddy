import { describe, expect, it } from 'vitest';
import type { IbkrCashSnapshot } from '@foliobuddy/shared';
import type { BrokerSyncReviewRow, Position } from '@/lib/types';
import {
  brokerCashName,
  canSyncTiger,
  isOwnedTigerPosition,
  isTigerCashPosition,
  brokerSyncChanges,
  tigerSyncFailure,
} from '../tigerSync';

// Fictional values only.
const cash = (balances: Array<[string, number]>, source: 'tiger' | 'ibkr' = 'tiger') =>
  ({
    source,
    capturedAt: '2026-12-15T02:00:00.000Z',
    baseCurrency: 'USD',
    baseCash: 0,
    baseToUsd: 1,
    netCashUsd: 0,
    balances: balances.map(([currency, cashBalance]) => ({
      currency,
      cashBalance,
      fxRateToUsd: 1,
    })),
  }) as IbkrCashSnapshot;
const row = (overrides: Partial<BrokerSyncReviewRow>): BrokerSyncReviewRow => ({
  id: 'row',
  symbol: 'ACME',
  previousQuantity: 10,
  quantity: 10,
  previousAvgCostNative: 5,
  avgCostNative: 5,
  costCurrency: 'USD',
  cash: false,
  ...overrides,
});
const position = (overrides: Record<string, unknown>) =>
  ({
    storageType: 'BROKERAGE',
    storageLocation: 'Tiger',
    custodyOf: null,
    asset: { category: 'EQUITY' },
    ...overrides,
  }) as unknown as Position;

describe('Tiger sync helpers', () => {
  it('counts only owned Tiger stocks and cash as records a sync may change', () => {
    expect(isOwnedTigerPosition(position({}))).toBe(true);
    expect(isOwnedTigerPosition(position({ asset: { category: 'CASH' } }))).toBe(true);
    expect(isOwnedTigerPosition(position({ storageLocation: 'IBKR' }))).toBe(false);
    expect(isOwnedTigerPosition(position({ custodyOf: 'Sam' }))).toBe(false);
    expect(isOwnedTigerPosition(position({ asset: { category: 'UNIT_TRUST' } }))).toBe(false);
  });

  it('finds the synced Tiger cash record, and no other cash record', () => {
    const tigerCash = position({ asset: { category: 'CASH' }, ibkrCash: cash([]) });
    expect(isTigerCashPosition(tigerCash)).toBe(true);
    expect(isTigerCashPosition(position({ asset: { category: 'CASH' } }))).toBe(false);
    expect(isTigerCashPosition({ ...tigerCash, storageLocation: 'IBKR' } as Position)).toBe(false);
    expect(isTigerCashPosition({ ...tigerCash, custodyOf: 'Sam' } as Position)).toBe(false);
  });

  it('names a synced cash record after its broker', () => {
    expect(brokerCashName(position({}))).toBeUndefined();
    expect(brokerCashName(position({ ibkrCash: cash([]) }))).toBe('Tiger Cash & Debt');
    expect(brokerCashName(position({ storageLocation: 'IBKR', ibkrCash: cash([]) }))).toBe(
      'IBKR Cash & Debt'
    );
  });

  it('offers a sync only for a connected account that this user may sync', () => {
    const connected = { available: true, connected: true, testing: false, login: null };
    expect(canSyncTiger(undefined)).toBe(false);
    expect(canSyncTiger({ available: false })).toBe(false);
    expect(canSyncTiger({ ...connected, connected: false })).toBe(false);
    expect(canSyncTiger({ ...connected, canConnect: false })).toBe(false);
    expect(canSyncTiger({ ...connected, canConnect: true })).toBe(true);
  });

  it('lists only the holdings and currencies that change', () => {
    const changes = brokerSyncChanges(
      [
        row({ id: 'same' }),
        row({ id: 'shares', symbol: 'BOLT', quantity: 12 }),
        row({ id: 'cost', symbol: 'CORE', previousAvgCostNative: null, avgCostNative: 7.5 }),
        row({ id: 'cash-row', symbol: 'USD', cash: true, quantity: 99 }),
      ],
      cash([
        ['USD', 150],
        ['SGD', 20],
      ]),
      cash([
        ['USD', 100],
        ['SGD', 20],
        ['HKD', -5],
      ])
    );
    expect(changes.positions.map((p) => p.id)).toEqual(['shares', 'cost']);
    expect(changes.positions[0]).not.toHaveProperty('cash');
    expect(changes.cash).toEqual([
      { currency: 'HKD', previous: -5, current: null },
      { currency: 'USD', previous: 100, current: 150 },
    ]);
  });

  it('shows every currency as new before the first sync', () => {
    expect(brokerSyncChanges([], cash([['USD', 40]]), null).cash).toEqual([
      { currency: 'USD', previous: null, current: 40 },
    ]);
  });

  it("uses the server's fixed text, or a fixed sentence for a result code", () => {
    expect(tigerSyncFailure({ message: 'Tiger needs a broker snapshot to sync' })).toBe(
      'Tiger needs a broker snapshot to sync'
    );
    expect(tigerSyncFailure({})).toBe('The Tiger sync stopped. Sync again later.');
    expect(tigerSyncFailure({ result: 'unavailable' })).not.toMatch(/Check again/);
    expect(tigerSyncFailure({ result: 'not-a-code' })).toMatch(/Sync again/);
  });
});
