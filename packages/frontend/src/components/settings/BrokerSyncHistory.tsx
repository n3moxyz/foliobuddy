import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { captureAuthSession, isAuthSessionCurrent } from '@/lib/authSession';
import { failureDescription } from '@/lib/mutationFeedback';
import { toast } from '@/lib/toast';
import type { BrokerSyncReviewRow } from '@/lib/types';
import { formatDateTime, formatNativePrice } from '@/lib/utils';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';
import { Button } from '@/components/ui/button';
import { DeferredStatus } from '@/components/ui/deferred-status';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';
import { AUTO_SYNC_QUERY_KEY, type BrokerReview } from '@/components/portfolio/brokerAutoSync';

/** How many saved syncs the history lists. The newest is the one a restore usually wants. */
const SHOWN_RUNS = 5;

/**
 * Settings → Sync History under a broker connection: the saved syncs, newest first, each
 * with an undo. An undo puts back the broker's records from before that sync. It is
 * checked first, then confirmed. The server refuses it when a record changed after the
 * sync. IBKR also lists its cash edits, which the IBKR cash editor saves the same way.
 */
export function BrokerSyncHistory({ review }: { review: BrokerReview }) {
  const client = useQueryClient();
  const { formatCurrency, formatQuantity, maskMoney } = useMoneyFormatter();
  const { broker } = review;
  const runs = useQuery({ queryKey: review.runsQueryKey, queryFn: review.getRuns });
  const restore = useMutation({
    meta: { showsOwnError: true },
    mutationFn: ({ id, apply }: { id: string; apply: boolean }) =>
      review.restore(id, apply ? 'apply' : 'preview'),
  });
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [changes, setChanges] = useState<BrokerSyncReviewRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = restore.isPending;

  function choose(id: string | null) {
    setRestoreId(id);
    setChanges(null);
    setError(null);
  }

  async function run(apply: boolean) {
    if (!restoreId) return;
    const session = captureAuthSession();
    setError(null);
    try {
      const result = await restore.mutateAsync({ id: restoreId, apply });
      if (!isAuthSessionCurrent(session)) return;
      if (!apply) return setChanges(result.review);
      choose(null);
      await Promise.all(
        [review.runsQueryKey, ['positions'], ['portfolio'], AUTO_SYNC_QUERY_KEY].map((queryKey) =>
          client.invalidateQueries({ queryKey })
        )
      );
      toast.success(`${broker} sync undone`);
    } catch (cause) {
      if (isAuthSessionCurrent(session)) setError(failureDescription(cause));
    }
  }

  const cost = (value: number | null, currency: string | null) =>
    value == null ? 'Not saved' : maskMoney(formatNativePrice(value, currency ?? 'USD'));

  if (runs.isPending)
    return (
      <p className="text-sm text-muted-foreground">
        <span aria-hidden="true">Loading saved syncs…</span>
        <DeferredStatus>Loading saved syncs…</DeferredStatus>
      </p>
    );
  if (runs.isError && !runs.data)
    return (
      <QueryErrorNotice
        subject={`your ${broker} sync history`}
        hasData={false}
        retrying={runs.isFetching}
        onRetry={() => void runs.refetch()}
      />
    );
  const list = runs.data ?? [];
  if (list.length === 0)
    return <p className="text-sm text-muted-foreground">No {broker} sync has been saved yet.</p>;
  return (
    <div className="space-y-3">
      <ul className="divide-y text-sm">
        {list.slice(0, SHOWN_RUNS).map((saved) => (
          <li key={saved.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>
              {formatDateTime(saved.createdAt)}
              {saved.kind === 'cash' && <span className="text-muted-foreground"> · Cash edit</span>}
              {saved.restoredAt && <span className="text-muted-foreground"> · Undone</span>}
            </span>
            {!saved.restoredAt && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-0"
                disabled={busy}
                aria-expanded={restoreId === saved.id}
                onClick={() => choose(saved.id)}
              >
                Undo…
              </Button>
            )}
          </li>
        ))}
      </ul>
      {restoreId && (
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-sm">
            Put back your {broker} shares, average costs and cash from before this sync. FolioBuddy
            first checks that nothing changed after it.
          </p>
          {changes && (
            <ul className="space-y-1 text-sm">
              {changes.map((row) => (
                <li key={row.id}>
                  {row.cash ? (
                    <>
                      Net cash (USD): {formatCurrency(row.previousQuantity, 'USD', 2)} →{' '}
                      {formatCurrency(row.quantity, 'USD', 2)}
                    </>
                  ) : (
                    <>
                      {row.symbol}: {formatQuantity(row.previousQuantity, 'EQUITY')} →{' '}
                      {formatQuantity(row.quantity, 'EQUITY')} shares. Average cost{' '}
                      {cost(row.previousAvgCostNative, row.costCurrency)} →{' '}
                      {cost(row.avgCostNative, row.costCurrency)}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {changes ? (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="min-h-11 sm:min-h-0"
                disabled={busy}
                onClick={() => void run(true)}
              >
                {busy ? 'Undoing…' : 'Undo This Sync'}
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-0"
                disabled={busy}
                onClick={() => void run(false)}
              >
                {busy ? 'Checking…' : 'Check What Changes'}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-0"
              disabled={busy}
              onClick={() => choose(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
