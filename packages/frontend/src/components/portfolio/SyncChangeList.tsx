import { formatNativeAmount, formatNativePrice } from '@/lib/utils';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';
import type { SyncCashChange, SyncPositionChange } from './tigerSync';

/**
 * The changes of one broker sync, for the IBKR and the Tiger review: shares and average
 * cost for each holding, and the cash or debt in each currency. Money and quantities follow
 * the privacy setting.
 */
export function SyncChangeList({
  positions,
  cash,
}: {
  positions: SyncPositionChange[];
  cash: SyncCashChange[];
}) {
  const { maskMoney, formatQuantity } = useMoneyFormatter();
  if (positions.length === 0 && cash.length === 0) return null;
  return (
    <dl className="divide-y text-sm">
      {positions.map((row) => (
        <div key={row.id} className="space-y-1 py-3">
          <dt className="font-medium">{row.symbol}</dt>
          {row.quantity !== row.previousQuantity && (
            <dd>
              Shares: {formatQuantity(row.previousQuantity, 'EQUITY')} →{' '}
              {formatQuantity(row.quantity, 'EQUITY')}
            </dd>
          )}
          {row.avgCostNative !== row.previousAvgCostNative && (
            <dd className="text-muted-foreground">
              Average cost:{' '}
              {row.previousAvgCostNative == null
                ? 'Not saved'
                : maskMoney(formatNativePrice(row.previousAvgCostNative, row.costCurrency))}{' '}
              → {maskMoney(formatNativePrice(row.avgCostNative, row.costCurrency))}
            </dd>
          )}
        </div>
      ))}
      {cash.map((row) => (
        <div key={row.currency} className="space-y-1 py-3">
          <dt className="font-medium">{row.currency} Cash / Debt</dt>
          <dd className="font-mono text-muted-foreground">
            {row.previous == null
              ? 'Not recorded'
              : maskMoney(formatNativeAmount(row.previous, row.currency))}{' '}
            →{' '}
            {row.current == null
              ? 'No balance reported'
              : maskMoney(formatNativeAmount(row.current, row.currency))}
          </dd>
        </div>
      ))}
    </dl>
  );
}
