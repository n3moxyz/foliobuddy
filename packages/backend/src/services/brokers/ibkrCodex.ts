import { ibkrYahooSymbol, validateIbkrCapture } from '../ibkrCapture.js';
import { parseBrokerSnapshot, type BrokerSnapshot } from './snapshot.js';

/**
 * Maps a capture from the Codex IBKR connector (two live reads) to a broker snapshot.
 * Validates the capture first, so every completeness and cash-tally check still runs.
 */
export function ibkrCaptureSnapshot(raw: unknown): BrokerSnapshot {
  const { capture, cash } = validateIbkrCapture(raw);
  return parseBrokerSnapshot({
    version: 1,
    source: 'ibkr-codex',
    storageLocation: 'IBKR',
    readStartedAt: capture.first.capturedAt,
    asOf: capture.second.capturedAt,
    // IBKR keeps reporting closed contracts at zero. Reconciliation closes holdings only
    // with execution evidence, so zero rows carry no information and are left out.
    holdings: capture.second.positions
      .filter((p) => p.position !== 0)
      .map((p) => ({
        instrumentId: p.contract_id,
        yahooSymbol: ibkrYahooSymbol(p),
        currency: p.currency,
        quantity: p.position,
        avgCostNative: p.average_price,
        assetClass: p.asset_class,
      })),
    cash: {
      baseCurrency: cash.baseCurrency,
      baseCash: cash.baseCash,
      baseToUsd: cash.baseToUsd,
      netCashUsd: cash.netCashUsd,
      balances: cash.balances,
    },
    executions: capture.executions,
    executionsFrom: capture.executionsFrom,
  } satisfies BrokerSnapshot);
}
