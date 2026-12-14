import { isBrokerCash, requireIbkr } from './ibkrCapture.js';
import type { IbkrTransaction, SyncLocation } from './ibkrSyncService.js';

/**
 * Finds or creates the owner's single USD cash record at a broker account. A broker sync
 * writes the account's cash and debt, in every currency, to this one record.
 * It starts at zero, so creating it changes no total.
 */
export async function findOrCreateBrokerCashPosition(
  tx: IbkrTransaction,
  userId: string,
  location: SyncLocation
) {
  const existing = await tx.position.findMany({
    where: {
      userId,
      custodyOf: null,
      storageType: 'BROKERAGE',
      storageLocation: location,
      asset: { category: 'CASH' },
    },
    include: { asset: true },
  });
  requireIbkr(existing.length <= 1, `Multiple ${location} cash records need review`);
  if (existing.length) {
    requireIbkr(
      isBrokerCash(existing[0], location) && existing[0].asset.symbol === 'USD',
      `${location} currency balances need the USD account record`
    );
    return existing[0];
  }
  const assets = await tx.asset.findMany({
    where: {
      symbol: 'USD',
      category: 'CASH',
      nativeCurrency: 'USD',
      priceProvider: 'manual',
      currentPriceUsd: 1,
    },
  });
  requireIbkr(assets.length <= 1, 'Multiple USD cash identities need review');
  const asset =
    assets[0] ??
    (await tx.asset.create({
      data: {
        symbol: 'USD',
        name: 'US Dollar',
        category: 'CASH',
        nativeCurrency: 'USD',
        priceProvider: 'manual',
        currentPriceUsd: 1,
      },
    }));
  return tx.position.create({
    data: {
      userId,
      assetId: asset.id,
      quantity: 0,
      avgCostUsd: 1,
      storageType: 'BROKERAGE',
      storageLocation: location,
      marketValueUsd: 0,
      unrealizedPnL: 0,
      unrealizedPnLPct: 0,
    },
    include: { asset: true },
  });
}
