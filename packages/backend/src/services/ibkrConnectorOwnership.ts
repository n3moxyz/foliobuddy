import { isBrokerCash, requireIbkr } from './ibkrCapture.js';
import type { IbkrTransaction, SyncLocation } from './ibkrSyncService.js';

/** Recheck the current owner, broker, custody and exact USD cash identity. */
export async function ownedIbkrCash(tx: IbkrTransaction, userId: string, cashPositionId: string) {
  return ownedBrokerCash(tx, userId, 'IBKR', cashPositionId);
}

/**
 * The owner's single USD cash record at `location`. With `cashPositionId` it must be that
 * row. Refuses when the owner has none, several, or one that is not the USD record.
 */
export async function ownedBrokerCash(
  tx: IbkrTransaction,
  userId: string,
  location: SyncLocation,
  cashPositionId?: string
) {
  const rows = await tx.position.findMany({
    where: {
      userId,
      custodyOf: null,
      storageType: 'BROKERAGE',
      storageLocation: location,
      asset: { category: 'CASH' },
    },
    include: { asset: true },
    take: 2,
  });
  const row = cashPositionId ? rows.find((candidate) => candidate.id === cashPositionId) : rows[0];
  requireIbkr(
    rows.length === 1 &&
      row &&
      isBrokerCash(row, location) &&
      row.asset.symbol === 'USD' &&
      row.asset.nativeCurrency === 'USD' &&
      row.asset.priceProvider === 'manual' &&
      row.asset.currentPriceUsd === 1,
    `Select exactly one owned ${location} USD cash position`
  );
  return row;
}

/** Only an authenticated enrollment/pair approval can establish this immutable binding. */
export async function bindIbkrConnector(
  tx: IbkrTransaction,
  userId: string,
  connectorFingerprint: string
) {
  const binding = await tx.ibkrConnectorBinding.findUnique({ where: { connectorFingerprint } });
  if (!binding) {
    await tx.ibkrConnectorBinding.create({ data: { connectorFingerprint, userId } });
    return;
  }
  requireIbkr(binding.userId === userId, 'This IBKR connection is unavailable for this owner');
}

export async function requireIbkrConnector(
  tx: IbkrTransaction,
  userId: string,
  connectorFingerprint: string
) {
  const binding = await tx.ibkrConnectorBinding.findUnique({ where: { connectorFingerprint } });
  requireIbkr(binding?.userId === userId, 'This IBKR connection is unavailable for this owner');
}
