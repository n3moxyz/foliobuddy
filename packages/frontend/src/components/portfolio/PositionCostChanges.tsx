import { FileText } from 'lucide-react';
import { usePositionCostChanges } from '@/hooks/usePortfolio';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';
import { flexReportDate } from '@/lib/flexComparison';
import type { PositionCostChange } from '@/lib/types';
import { formatDateTime, formatNativePrice, priceDecimals } from '@/lib/utils';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';

const SOURCE_LABEL: Record<PositionCostChange['source'], string> = {
  statement: 'IBKR statement',
  live: 'IBKR live average',
  restore: 'IBKR sync undone',
};

/**
 * Position details → Cost Changes. Each IBKR sync or restore that changed the native average
 * cost leaves one note here. Shows nothing until the position has a note.
 */
export function PositionCostChanges({ positionId }: { positionId: string }) {
  const query = usePositionCostChanges(positionId);
  const { maskMoney } = useMoneyFormatter();
  const changes = query.data ?? [];
  // Two decimals at least, so a small change in a large price still shows.
  const price = (value: number | null, currency: string) =>
    value === null
      ? 'Not set'
      : maskMoney(formatNativePrice(value, currency, Math.max(2, priceDecimals(value))));

  if (!changes.length && !query.isError) return null;
  return (
    <div className="border-t pt-4">
      <div className="mb-3 flex items-center gap-2">
        <FileText aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Cost Changes
        </p>
      </div>
      {changes.length > 0 && (
        <ul className="divide-y rounded-md border">
          {changes.map((change) => (
            <li
              key={change.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="text-xs font-medium">{SOURCE_LABEL[change.source]}</p>
                <p className="text-xs text-muted-foreground">
                  {formatDateTime(change.createdAt)}
                  {change.statementAsOf &&
                    ` · Statement for ${flexReportDate(change.statementAsOf)}`}
                </p>
              </div>
              <p className="whitespace-nowrap font-mono text-sm tabular-nums">
                {price(change.previousAvgCostNative, change.currency)}{' '}
                <span aria-hidden="true">→</span>
                <span className="sr-only">to</span> {price(change.avgCostNative, change.currency)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {query.isError && (
        <QueryErrorNotice
          subject="this position's cost changes"
          hasData={changes.length > 0}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      )}
    </div>
  );
}
