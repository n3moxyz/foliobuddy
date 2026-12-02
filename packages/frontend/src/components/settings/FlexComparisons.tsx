import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AssetCategory } from '@foliobuddy/shared';
import { api } from '@/lib/api';
import {
  comparisonSummary,
  differenceCount,
  flexCheckStatus,
  flexReportDate,
} from '@/lib/flexComparison';
import { FLEX_TONE_CLASS } from '@/lib/ibkrFlex';
import type { FlexComparison } from '@/lib/types';
import { formatDateTime, formatNativeAmount, formatNativePrice, priceDecimals } from '@/lib/utils';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';
import { DeferredStatus } from '@/components/ui/deferred-status';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';

export const IBKR_FLEX_COMPARISONS_KEY = ['brokers', 'ibkr-flex', 'comparisons'] as const;

/**
 * Settings → IBKR Flex Connection → Flex vs Codex Check. Lists how each day's Flex report
 * compared with the closest sync from the Mac. Read-only: nothing here changes holdings.
 */
export function FlexComparisons({ checkRunning }: { checkRunning: boolean }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: IBKR_FLEX_COMPARISONS_KEY,
    queryFn: api.getIbkrFlexComparisons,
    select: (response) => response.comparisons,
  });
  // A check that just finished may have stored a new comparison.
  const wasRunning = useRef(checkRunning);
  useEffect(() => {
    if (wasRunning.current && !checkRunning)
      void client.invalidateQueries({ queryKey: IBKR_FLEX_COMPARISONS_KEY });
    wasRunning.current = checkRunning;
  }, [checkRunning, client]);

  const comparisons = query.data;
  const status = comparisons ? flexCheckStatus(comparisons) : null;
  return (
    <section aria-labelledby="flex-comparisons-heading" className="space-y-2">
      <h3 id="flex-comparisons-heading" className="text-sm font-semibold">
        Flex vs Codex Check
      </h3>
      <p className="text-sm text-muted-foreground">
        Each day FolioBuddy compares the latest Flex report with the closest sync from your Mac. It
        changes nothing. Three reports in a row without unexplained differences pass the check.
      </p>
      {query.isPending ? (
        <p className="text-sm text-muted-foreground">
          <span aria-hidden="true">Loading comparisons…</span>
          <DeferredStatus>Loading comparisons…</DeferredStatus>
        </p>
      ) : comparisons?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No comparisons yet. One runs each evening, and after Check Connection, when your Mac has
          synced in the last 2 days.
        </p>
      ) : comparisons ? (
        <>
          {status && <p className={`text-sm ${FLEX_TONE_CLASS[status.tone]}`}>{status.text}</p>}
          <ul className="divide-y rounded-md border">
            {comparisons.map((comparison) => (
              <ComparisonRow key={comparison.id} comparison={comparison} />
            ))}
          </ul>
        </>
      ) : null}
      {query.isError && (
        <QueryErrorNotice
          subject="your Flex comparisons"
          hasData={!!comparisons}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      )}
    </section>
  );
}

function ComparisonRow({ comparison }: { comparison: FlexComparison }) {
  const summary = comparisonSummary(comparison);
  const heading = (
    <span className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
      <span className="font-medium">Report for {flexReportDate(comparison.flexAsOf)}</span>
      <span className={FLEX_TONE_CLASS[summary.tone]}>{summary.text}</span>
      <span className="w-full text-xs text-muted-foreground">
        Compared with the Mac sync of {formatDateTime(comparison.codexAsOf)}
      </span>
    </span>
  );
  if (differenceCount(comparison) === 0) return <li className="px-3 py-2.5 text-sm">{heading}</li>;
  return (
    <li className="text-sm">
      <details>
        <summary className="cursor-pointer rounded-sm px-3 py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {heading}
        </summary>
        <DifferenceTable comparison={comparison} />
      </details>
    </li>
  );
}

const status = (explained: boolean) => (explained ? 'Explained by trades' : 'Unexplained');

const FIELD_LABEL = {
  quantity: 'quantity',
  avgCost: 'average cost',
  identity: 'ticker',
  trades: 'traded, but in neither read',
} as const;

function DifferenceTable({ comparison }: { comparison: FlexComparison }) {
  const { formatQuantity, maskMoney } = useMoneyFormatter();
  const { details } = comparison;
  // Two decimals at least, so a 0.1% gap in a large price still shows.
  const price = (value: number | string | null, currency: string) => {
    if (value === null) return 'Not listed';
    if (typeof value === 'string') return value;
    return maskMoney(formatNativePrice(value, currency, Math.max(2, priceDecimals(value))));
  };
  const cash = (value: number | null, currency: string) =>
    value === null ? 'Not listed' : maskMoney(formatNativeAmount(value, currency));
  const shares = (value: number | string | null) =>
    typeof value === 'number'
      ? formatQuantity(value, AssetCategory.EQUITY)
      : (value ?? 'Not listed');
  const rows = [
    ...details.holdings.map((d) => ({
      item: `${d.symbol} ${FIELD_LABEL[d.field]}`,
      flex:
        d.field === 'quantity' || d.field === 'trades' ? shares(d.flex) : price(d.flex, d.currency),
      codex:
        d.field === 'quantity' || d.field === 'trades'
          ? shares(d.codex)
          : price(d.codex, d.currency),
      explained: d.explained,
      // A statement cost differs from the live average by design. The sync takes the
      // statement's only while the holding has not traded since its close.
      status:
        d.field === 'avgCost' && d.explained ? 'Expected: statement cost' : status(d.explained),
    })),
    ...details.cash.map((d) => ({
      item: `${d.currency} cash`,
      flex: cash(d.flex, d.currency),
      codex: cash(d.codex, d.currency),
      explained: d.explained,
      status: status(d.explained),
    })),
    ...details.executions.map((d) => ({
      item: `${d.side === 'BUY' ? 'Buy' : 'Sell'} ${formatQuantity(d.quantity, AssetCategory.EQUITY)} ${d.symbol}, ${formatDateTime(d.date)}`,
      flex: d.onlyIn === 'flex' ? 'Listed' : 'Not listed',
      codex: d.onlyIn === 'codex' ? 'Listed' : 'Not listed',
      explained: false,
      status: status(false),
    })),
  ];
  const listed = rows.length;
  const total = differenceCount(comparison);
  return (
    <div className="overflow-x-auto px-3 pb-3">
      <table className="w-full text-xs">
        <caption className="sr-only">
          Differences in the report for {flexReportDate(comparison.flexAsOf)}
        </caption>
        <thead className="text-left text-muted-foreground">
          <tr>
            <th scope="col" className="py-1 pr-3 font-medium">
              Item
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Flex
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Codex
            </th>
            <th scope="col" className="py-1 font-medium">
              Status
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {rows.map((row, index) => (
            // Two rows can share every field, such as two identical unmatched fills.
            <tr key={`${row.item}-${index}`} className="border-t">
              <td className="py-1 pr-3">{row.item}</td>
              <td className="whitespace-nowrap py-1 pr-3">{row.flex}</td>
              <td className="whitespace-nowrap py-1 pr-3">{row.codex}</td>
              <td className={`py-1 ${row.explained ? '' : 'text-warning'}`}>{row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {total > listed && (
        <p className="pt-1 text-xs text-muted-foreground">
          Showing {listed} of {total} differences.
        </p>
      )}
    </div>
  );
}
