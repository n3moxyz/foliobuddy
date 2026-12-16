import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { captureAuthSession, isAuthSessionCurrent } from '@/lib/authSession';
import { failureDescription } from '@/lib/mutationFeedback';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import type { Position, TigerSyncResult, TigerSyncStatus } from '@/lib/types';
import { formatDateTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { DeferredStatus } from '@/components/ui/deferred-status';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SyncChangeList } from './SyncChangeList';
import { AUTO_SYNC_QUERY_KEY, BROKER_REVIEW_POLL_MS, type BrokerReview } from './brokerAutoSync';
import { brokerSyncChanges } from './tigerSync';

interface BrokerSyncReviewProps {
  review: BrokerReview;
  /** The broker's cash record, for the cash balances before the sync. */
  cashPosition?: Position;
  /** Tells the host when the dialog opens or closes, so it stays mounted while open. */
  onOpenChange?: (open: boolean) => void;
}

/**
 * The review of a daily sync that waits for the owner. The server reads the broker again
 * and shows what would change. The owner saves the changes or dismisses the review. Nothing
 * is saved until the owner confirms.
 */
export function BrokerSyncReview({ review, cashPosition, onOpenChange }: BrokerSyncReviewProps) {
  const client = useQueryClient();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<TigerSyncResult | null>(null);
  const sync = useQuery({
    queryKey: review.syncQueryKey,
    queryFn: review.getSync,
    enabled: open,
    // The server reads the broker in the background. Poll until the preview or a failure.
    refetchInterval: ({ state: { data } }) =>
      data?.state === 'reading' ? BROKER_REVIEW_POLL_MS : false,
    retry: false,
  });
  // Each step shows its own error in the dialog, so the global toast stays quiet.
  const start = useMutation({ meta: { showsOwnError: true }, mutationFn: () => review.start() });
  const apply = useMutation({
    meta: { showsOwnError: true },
    mutationFn: (previewState: string) => review.apply(previewState),
  });
  const cancel = useMutation({ meta: { showsOwnError: true }, mutationFn: () => review.cancel() });
  const dismiss = useMutation({
    meta: { showsOwnError: true },
    mutationFn: () => api.dismissAutoSyncReview(review.connector),
  });

  const data = sync.data;
  const starting = start.isPending;
  const reading = starting || data?.state === 'reading';
  const saving = apply.isPending || dismiss.isPending;
  const busy = reading || saving;
  const preview = !saved && !starting && data?.state === 'ready' ? data : null;
  const failure = !saved && !starting && data?.state === 'failed' ? review.failure(data) : null;
  const changes = (source: Pick<TigerSyncResult, 'review' | 'cash'>) =>
    brokerSyncChanges(source.review, source.cash, cashPosition?.ibkrCash);

  async function refreshAfterSave() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['positions'] }),
      client.invalidateQueries({ queryKey: ['portfolio'] }),
      client.invalidateQueries({ queryKey: review.runsQueryKey }),
      client.invalidateQueries({ queryKey: AUTO_SYNC_QUERY_KEY }),
    ]);
  }

  function openReview() {
    setError(null);
    setSaved(null);
    setOpen(true);
    // A preview that still waits is shown as it is. Otherwise read the broker now.
    const held = client.getQueryData<TigerSyncStatus>(review.syncQueryKey);
    if (!busy && held?.state !== 'ready') void read();
  }

  /** Asks the server to read the broker and prepare a preview. Changes no holding. */
  async function read() {
    const session = captureAuthSession();
    setError(null);
    setSaved(null);
    try {
      await client.cancelQueries({ queryKey: review.syncQueryKey });
      const next = await start.mutateAsync();
      if (!isAuthSessionCurrent(session)) return;
      client.setQueryData<TigerSyncStatus>(review.syncQueryKey, next);
      // The cash record may be new: show it in the broker group.
      void client.invalidateQueries({ queryKey: ['positions'] });
    } catch (cause) {
      if (isAuthSessionCurrent(session)) setError(failureDescription(cause));
    }
  }

  async function save() {
    if (!preview) return;
    const session = captureAuthSession();
    setError(null);
    try {
      const result = await apply.mutateAsync(preview.previewState);
      if (!isAuthSessionCurrent(session)) return;
      setSaved(result);
      client.setQueryData<TigerSyncStatus>(review.syncQueryKey, { state: 'idle' });
      await refreshAfterSave();
      if (result.verified) toast.success(`${review.broker} changes saved and verified`);
    } catch (cause) {
      if (!isAuthSessionCurrent(session)) return;
      setError(failureDescription(cause));
      // A refused save spends the preview on the server. Read its state again.
      void client.invalidateQueries({ queryKey: review.syncQueryKey });
    }
  }

  /** Ends the review without saving. The notice goes away until the next daily sync. */
  async function dismissReview() {
    const session = captureAuthSession();
    setError(null);
    try {
      await dismiss.mutateAsync();
      if (!isAuthSessionCurrent(session)) return;
      client.setQueryData<TigerSyncStatus>(review.syncQueryKey, { state: 'idle' });
      await client.invalidateQueries({ queryKey: AUTO_SYNC_QUERY_KEY });
      setOpen(false);
      toast.success(`${review.broker} review dismissed. Nothing was saved.`);
    } catch (cause) {
      if (isAuthSessionCurrent(session)) setError(failureDescription(cause));
    }
  }

  /** Closes the dialog and drops the preview on the server. The notice stays. */
  async function close() {
    setOpen(false);
    setError(null);
    setSaved(null);
    if (saved || (!preview && !reading)) return;
    try {
      await cancel.mutateAsync();
      client.setQueryData<TigerSyncStatus>(review.syncQueryKey, { state: 'idle' });
    } catch {
      // The preview expires on the server by itself. Nothing was saved either way.
    }
  }

  const phase = saved
    ? saved.verified
      ? 'Saved and verified'
      : 'Saved, but not verified'
    : saving
      ? 'Saving…'
      : reading
        ? `Reading your ${review.broker} account…`
        : preview
          ? preview.unchanged
            ? 'Nothing to change'
            : 'Review the changes'
          : failure || error
            ? 'The review needs attention'
            : 'Ready to review';
  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 sm:min-h-0"
        onClick={openReview}
      >
        Review Changes
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else if (!saving) void close();
        }}
      >
        <DialogContent
          mobileSheet
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
        >
          <DialogHeader className="pr-10 text-left">
            <DialogTitle>Review {review.broker} Sync</DialogTitle>
            <DialogDescription>
              The daily sync found changes it does not save by itself. Save them, or dismiss the
              review to keep your records as they are.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <p className="flex items-center gap-2 text-sm font-medium">
              {busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
              <span aria-hidden="true">{phase}</span>
              <DeferredStatus>{phase}</DeferredStatus>
            </p>
            {reading && (
              <p className="text-sm text-muted-foreground">
                This can take up to a minute. Nothing is saved yet.
              </p>
            )}
            {preview && (
              <>
                <p className="text-sm text-muted-foreground">
                  {preview.unchanged
                    ? `Your ${review.broker} shares, average costs and cash already match. Saving records this read as the latest check.`
                    : `${review.broker} reports these differences from your saved records. Average cost becomes the average ${review.broker} reports.`}
                </p>
                <SyncChangeList {...changes(preview)} />
                <p className="text-xs text-muted-foreground">
                  Read from {review.broker}: {formatDateTime(preview.asOf)}. Save before{' '}
                  {formatDateTime(preview.expiresAt)}, or sync again.
                </p>
              </>
            )}
            {saved && (
              <>
                <p
                  className={
                    saved.verified ? 'text-sm text-muted-foreground' : 'text-sm text-warning'
                  }
                  role={saved.verified ? undefined : 'alert'}
                >
                  {saved.verified
                    ? `Your ${review.broker} records match the read you reviewed. Sync History in Settings can undo this sync.`
                    : `The sync was saved, but a record changed again before FolioBuddy could check it. Review your ${review.broker} holdings. Sync History in Settings can undo this sync.`}
                </p>
                <SyncChangeList {...changes(saved)} />
              </>
            )}
            {(failure || error) && (
              <p role="alert" className="text-sm text-destructive">
                {error ?? failure}
              </p>
            )}
            {sync.isError && !data && !starting && (
              <p role="alert" className="text-sm text-destructive">
                FolioBuddy could not load the {review.broker} review. Check your connection, then
                try again.
              </p>
            )}
          </div>
          <DialogFooter className="gap-2">
            {saved ? (
              <Button type="button" onClick={() => void close()}>
                Done
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void dismissReview()}
                >
                  {dismiss.isPending ? 'Dismissing…' : 'Dismiss'}
                </Button>
                {preview ? (
                  <Button type="button" disabled={saving} onClick={() => void save()}>
                    {apply.isPending
                      ? 'Saving…'
                      : preview.unchanged
                        ? 'Save Check'
                        : 'Save Changes'}
                  </Button>
                ) : (
                  !reading && (
                    <Button type="button" variant="outline" onClick={() => void read()}>
                      Sync Again
                    </Button>
                  )
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
