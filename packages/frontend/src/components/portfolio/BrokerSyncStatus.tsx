import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { tigerExpiry } from '@/lib/tiger';
import type { Position, TigerStatus } from '@/lib/types';
import { cn } from '@/lib/utils';
import { BrokerSyncReview } from './BrokerSyncReview';
import {
  AUTO_SYNC_QUERY_KEY,
  autoSyncLine,
  autoSyncReviewNotice,
  type BrokerReview,
} from './brokerAutoSync';
import { canSyncTiger } from './tigerSync';

/** The status changes once a day. A minute keeps group headers from refetching it. */
const STATUS_STALE_MS = 60_000;
/** The daily sync can finish while Portfolio stays open, so the status is read again. */
const STATUS_POLL_MS = 5 * 60_000;

/**
 * Under an IBKR or Tiger broker group: when the daily sync last ran and what it did. When
 * the sync left changes for review, a notice opens the review. This is the only place a
 * review appears. Renders nothing while the connection is off, missing or not this user's
 * to sync.
 */
export function BrokerSyncStatus({
  review,
  cashPosition,
}: {
  review: BrokerReview;
  cashPosition?: Position;
}) {
  // An open review stays mounted after its save clears the notice, so its result is seen.
  const [reviewOpen, setReviewOpen] = useState(false);
  const auto = useQuery({
    queryKey: AUTO_SYNC_QUERY_KEY,
    queryFn: api.getAutoSyncStatus,
    staleTime: STATUS_STALE_MS,
    refetchInterval: STATUS_POLL_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const connection = useQuery({
    queryKey: review.statusQueryKey,
    queryFn: review.getStatus,
    staleTime: STATUS_STALE_MS,
    retry: false,
  });
  const status = connection.data;
  const tiger = review.connector === 'tiger-oauth';
  if (!auto.data?.available || !status?.connected) return null;
  // The daily Tiger sync runs only for a user who may sync Tiger.
  if (tiger && !canSyncTiger(status as TigerStatus)) return null;

  const run = auto.data.connectors[review.connector];
  const expiry = tiger ? tigerExpiry((status as TigerStatus).expiresOn) : null;
  const line =
    expiry?.tone === 'error'
      ? { text: `Reconnect ${review.connection} in Settings`, tone: 'warning' as const }
      : autoSyncLine(run, review);
  return (
    <div className="space-y-2">
      <p
        className={cn(
          'text-xs',
          line.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'
        )}
      >
        {line.text}
        {expiry && expiry.tone !== 'error' && line.tone !== 'warning' && (
          <span className={expiry.tone === 'warning' ? 'text-warning' : undefined}>
            {' · '}
            {expiry.text}
          </span>
        )}
      </p>
      {((run?.needsReview && line.tone !== 'warning') || reviewOpen) && (
        <div className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm">
            {run?.needsReview ? autoSyncReviewNotice(run, review) : `${review.broker} review`}
          </p>
          <div className="shrink-0">
            <BrokerSyncReview
              review={review}
              cashPosition={cashPosition}
              onOpenChange={setReviewOpen}
            />
          </div>
        </div>
      )}
    </div>
  );
}
