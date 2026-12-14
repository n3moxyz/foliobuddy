import type { IbkrCashSnapshot } from '@foliobuddy/shared';
import { formatDateTime, formatNativeAmount } from '@/lib/utils';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';

/**
 * The currency balances behind a synced broker cash record, read-only. Used for Tiger:
 * the record's quantity is the account's net cash in USD, and a sync is what changes it.
 */
export function TigerCashSummary({ cash }: { cash: IbkrCashSnapshot }) {
  const { formatCurrency, maskMoney } = useMoneyFormatter();
  return (
    <section aria-label="Currency cash and debt" className="space-y-2">
      <h3 className="text-sm font-medium">Currency Balances</h3>
      <dl className="divide-y">
        {cash.balances.map((balance) => (
          <div
            key={balance.currency}
            className="flex flex-wrap items-center justify-between gap-2 py-2"
          >
            <dt className="flex items-center gap-2 text-sm">
              <span className="font-medium">{balance.currency}</span>
              <span
                className={`text-xs ${balance.cashBalance < 0 ? 'text-loss' : 'text-muted-foreground'}`}
              >
                {balance.cashBalance < 0 ? 'Debt' : 'Cash'}
              </span>
            </dt>
            <dd className="text-right font-mono text-sm">
              <p>{maskMoney(formatNativeAmount(balance.cashBalance, balance.currency))}</p>
              <p className="text-xs text-muted-foreground">
                {formatCurrency(balance.cashBalance * balance.fxRateToUsd, 'USD', 2)}
              </p>
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">
        Read from the broker: {formatDateTime(cash.capturedAt)}. To update these balances, sync the
        broker account. They cannot be edited by hand.
      </p>
    </section>
  );
}
