import type { IbkrCashSnapshot } from '@foliobuddy/shared';
import type { BrokerSyncReviewRow, Position, TigerStatus } from '@/lib/types';
import { tigerResult } from '@/lib/tiger';

/** Sync Tiger polls the server this often while it reads Tiger. A read takes about 20 s. */
export const TIGER_SYNC_POLL_MS = 3_000;

export const TIGER_SYNC_QUERY_KEY = ['brokers', 'tiger', 'sync'] as const;
export const TIGER_RUNS_QUERY_KEY = ['brokers', 'tiger', 'sync', 'runs'] as const;

/** A record a Tiger sync may change: owned, stored at Tiger, a stock or the cash record. */
export function isOwnedTigerPosition(position: Position) {
  return (
    position.storageType === 'BROKERAGE' &&
    position.storageLocation === 'Tiger' &&
    !position.custodyOf &&
    ['EQUITY', 'CASH'].includes(position.asset.category)
  );
}

/** The owned Tiger cash record that a sync saved the account's cash and debt on. */
export function isTigerCashPosition(position: Position) {
  return (
    isOwnedTigerPosition(position) && position.asset.category === 'CASH' && !!position.ibkrCash
  );
}

/** The synced cash record of a broker account shows as "<broker> Cash & Debt". */
export function brokerCashName(position: Position): string | undefined {
  if (!position.ibkrCash) return undefined;
  return `${position.storageLocation === 'Tiger' ? 'Tiger' : 'IBKR'} Cash & Debt`;
}

/** Sync Tiger shows only for a connected account that this user may sync. */
export function canSyncTiger(status: TigerStatus | undefined): boolean {
  return !!status?.available && !!status.connected && status.canConnect !== false;
}

export interface SyncPositionChange {
  id: string;
  symbol: string;
  previousQuantity: number;
  quantity: number;
  previousAvgCostNative: number | null;
  avgCostNative: number | null;
  costCurrency: string | null;
}
export interface SyncCashChange {
  currency: string;
  previous: number | null;
  current: number | null;
}

const sameNumber = (a: number | null, b: number | null) =>
  a === b || (a != null && b != null && a.toPrecision(12) === b.toPrecision(12));

/**
 * What a reviewed sync changes, in the shape the sync review list shows: the holdings
 * whose shares or average cost change, and each currency whose cash balance changes.
 * `previousCash` is the cash record's saved balances, or null before the first sync.
 */
export function tigerSyncChanges(
  review: BrokerSyncReviewRow[],
  cash: IbkrCashSnapshot,
  previousCash: IbkrCashSnapshot | null | undefined
): { positions: SyncPositionChange[]; cash: SyncCashChange[] } {
  const positions = review
    .filter(
      (row) =>
        !row.cash &&
        (!sameNumber(row.previousQuantity, row.quantity) ||
          !sameNumber(row.previousAvgCostNative, row.avgCostNative))
    )
    .map(({ cash: _cash, ...row }) => row);
  const before = new Map((previousCash?.balances ?? []).map((b) => [b.currency, b.cashBalance]));
  const after = new Map(cash.balances.map((b) => [b.currency, b.cashBalance]));
  const currencies = [...new Set([...before.keys(), ...after.keys()])].sort();
  return {
    positions,
    cash: currencies
      .map((currency) => ({
        currency,
        previous: before.get(currency) ?? null,
        current: after.get(currency) ?? null,
      }))
      .filter((row) => !sameNumber(row.previous, row.current)),
  };
}

/** Why a Tiger sync stopped, in words. The server sends a fixed code or its own fixed text. */
export function tigerSyncFailure(status: { result?: string; message?: string }): string {
  if (status.message) return status.message;
  return (
    tigerResult(status.result)?.text.replace(/Check again/g, 'Sync again') ??
    'The Tiger sync stopped. Sync again later.'
  );
}
