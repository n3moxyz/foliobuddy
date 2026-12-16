import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
  AUTO_SYNC_QUERY_KEY,
  autoSyncLine,
  type BrokerReview,
} from '@/components/portfolio/brokerAutoSync';
import { BrokerSyncHistory } from './BrokerSyncHistory';

/**
 * Under a connected broker in Settings: the last daily sync and the saved syncs, each with
 * an undo. A sync that waits for review is reviewed on the broker group in Portfolio.
 */
export function BrokerSyncSummary({ review }: { review: BrokerReview }) {
  const auto = useQuery({
    queryKey: AUTO_SYNC_QUERY_KEY,
    queryFn: api.getAutoSyncStatus,
    staleTime: 60_000,
    retry: false,
  });
  const run = auto.data?.available ? auto.data.connectors[review.connector] : null;
  const line = auto.data?.available ? autoSyncLine(run, review) : null;
  return (
    <div className="space-y-3 border-t pt-3">
      {line && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Daily Sync</h3>
          <p
            className={cn(
              'text-sm',
              line.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'
            )}
          >
            {line.text}
          </p>
          {run?.needsReview && (
            <p className="text-sm text-warning">
              Review the changes on the {review.broker} group in Portfolio.
            </p>
          )}
        </div>
      )}
      <div className="space-y-2">
        <h3 className="text-sm font-medium">Sync History</h3>
        <BrokerSyncHistory review={review} />
      </div>
    </div>
  );
}
