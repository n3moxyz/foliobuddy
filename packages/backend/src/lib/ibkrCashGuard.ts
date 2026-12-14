import { AppError } from '../middleware/errorHandler.js';

/** The aggregate balance cannot be changed as if it were a single USD pile. Covers IBKR and Tiger cash. */
export function requireUnmanagedCash(position: { ibkrCash?: unknown }) {
  if (position.ibkrCash)
    throw new AppError(
      'Sync this broker account instead. For IBKR you can also edit its currency balances',
      409
    );
}

export function isActiveIbkrPosition(position: {
  quantity: number;
  ibkrContractId?: number | null;
}) {
  return !(position.ibkrContractId != null && position.quantity === 0);
}
