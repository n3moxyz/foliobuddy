import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MoreHorizontal, RefreshCw } from 'lucide-react';
import { api } from '@/lib/api';
import { captureAuthSession, isAuthSessionCurrent } from '@/lib/authSession';
import { failureDescription } from '@/lib/mutationFeedback';
import { TIGER_QUERY_KEY } from '@/lib/tiger';
import { toast } from '@/lib/toast';
import type { Position, TigerSyncResult } from '@/lib/types';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SyncChangeList } from './SyncChangeList';
import { TigerSyncHistory } from './TigerSyncHistory';
import {
  TIGER_RUNS_QUERY_KEY,
  TIGER_SYNC_POLL_MS,
  TIGER_SYNC_QUERY_KEY,
  canSyncTiger,
  tigerSyncChanges,
  tigerSyncFailure,
} from './tigerSync';

/**
 * Sync Tiger, on the Tiger broker group. The server reads Tiger (about 20 seconds), the
 * owner reviews the changes, and only then are they saved. The broker data stays on the
 * server: this component sees the review and sends back the state it reviewed.
 * Renders nothing unless Tiger is connected and this user may sync it.
 */
export function TigerSyncButton({ cashPosition }: { cashPosition?: Position }) {
  const status = useQuery({
    queryKey: TIGER_QUERY_KEY,
    queryFn: api.getTigerStatus,
    staleTime: 60_000,
    retry: false,
  });
  if (!canSyncTiger(status.data)) return null;
  return <TigerSyncControl cashPosition={cashPosition} />;
}

type View = 'sync' | 'history';

function TigerSyncControl({ cashPosition }: { cashPosition?: Position }) {
  const client = useQueryClient();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('sync');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<TigerSyncResult | null>(null);
  const sync = useQuery({
    queryKey: TIGER_SYNC_QUERY_KEY,
    queryFn: api.getTigerSync,
    enabled: open,
    // The server reads Tiger in the background. Poll until the preview or a failure arrives.
    refetchInterval: ({ state: { data } }) =>
      data?.state === 'reading' ? TIGER_SYNC_POLL_MS : false,
    retry: false,
  });
  // Each step shows its own error in the dialog, so the global toast stays quiet.
  const start = useMutation({
    meta: { showsOwnError: true },
    mutationFn: async () => {
      // The account's cash and debt are saved on one cash record. The first sync adds it.
      await api.createTigerCashPosition();
      return api.previewTigerSync();
    },
  });
  const apply = useMutation({ meta: { showsOwnError: true }, mutationFn: api.applyTigerSync });
  const cancel = useMutation({ meta: { showsOwnError: true }, mutationFn: api.cancelTigerSync });

  const data = sync.data;
  const starting = start.isPending;
  const reading = starting || data?.state === 'reading';
  const saving = apply.isPending;
  const busy = reading || saving;
  const preview = !saved && !starting && data?.state === 'ready' ? data : null;
  const failure = !saved && !starting && data?.state === 'failed' ? tigerSyncFailure(data) : null;
  const changes = (source: Pick<TigerSyncResult, 'review' | 'cash'>) =>
    tigerSyncChanges(source.review, source.cash, cashPosition?.ibkrCash);

  async function refreshPortfolio() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['positions'] }),
      client.invalidateQueries({ queryKey: ['portfolio'] }),
      client.invalidateQueries({ queryKey: TIGER_RUNS_QUERY_KEY }),
    ]);
  }

  /** Asks the server to read Tiger and prepare a preview. Changes no holding. */
  async function read() {
    const session = captureAuthSession();
    setError(null);
    setSaved(null);
    try {
      await client.cancelQueries({ queryKey: TIGER_SYNC_QUERY_KEY });
      const next = await start.mutateAsync();
      if (!isAuthSessionCurrent(session)) return;
      client.setQueryData(TIGER_SYNC_QUERY_KEY, next);
      // The cash record may be new: show it in the Tiger group.
      void client.invalidateQueries({ queryKey: ['positions'] });
    } catch (cause) {
      if (isAuthSessionCurrent(session)) setError(failureDescription(cause));
    }
  }

  function openSync() {
    setView('sync');
    setError(null);
    setSaved(null);
    setOpen(true);
    // A preview that still waits for review is shown as it is. Otherwise read Tiger now.
    const held = client.getQueryData<typeof data>(TIGER_SYNC_QUERY_KEY);
    if (!busy && held?.state !== 'ready') void read();
  }

  async function save() {
    if (!preview) return;
    const session = captureAuthSession();
    setError(null);
    try {
      const result = await apply.mutateAsync(preview.previewState);
      if (!isAuthSessionCurrent(session)) return;
      setSaved(result);
      client.setQueryData(TIGER_SYNC_QUERY_KEY, { state: 'idle' });
      await refreshPortfolio();
      if (result.verified) toast.success('Tiger synced and verified');
    } catch (cause) {
      if (!isAuthSessionCurrent(session)) return;
      setError(failureDescription(cause));
      // A refused save spends the preview on the server. Read its state again.
      void client.invalidateQueries({ queryKey: TIGER_SYNC_QUERY_KEY });
    }
  }

  /** Closes the review without saving, and drops the preview on the server. */
  async function discard() {
    setOpen(false);
    if (saved || (!preview && !reading)) return;
    try {
      await cancel.mutateAsync();
      client.setQueryData(TIGER_SYNC_QUERY_KEY, { state: 'idle' });
    } catch {
      // The preview expires on the server by itself. Nothing was saved either way.
      toast.error("Couldn't cancel the Tiger sync", {
        description: 'Nothing was saved. The preview expires in a few minutes.',
      });
    }
  }

  const title = view === 'history' ? 'Tiger Sync History' : 'Sync Tiger';
  const phase = saved
    ? saved.verified
      ? 'Saved and verified'
      : 'Saved, but not verified'
    : saving
      ? 'Saving and verifying…'
      : reading
        ? 'Reading your Tiger account…'
        : preview
          ? preview.unchanged
            ? 'Nothing to change'
            : 'Review the changes'
          : failure || error
            ? 'Sync needs attention'
            : 'Ready to sync';
  return (
    <>
      <div className="inline-flex items-center gap-1">
        <Button
          ref={triggerRef}
          type="button"
          variant="outline"
          size="sm"
          aria-busy={busy}
          onClick={openSync}
        >
          {busy ? (
            <Loader2 className="mr-1 h-4 w-4 animate-spin motion-reduce:animate-none" />
          ) : (
            <RefreshCw className="mr-1 h-4 w-4" />
          )}
          {busy ? 'Syncing Tiger…' : 'Sync Tiger'}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label="Tiger sync options">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                setView('history');
                setError(null);
                setOpen(true);
              }}
            >
              Sync History
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) setOpen(true);
          else if (view === 'history') setOpen(false);
          else if (!saving) void discard();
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
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {view === 'history'
                ? 'Each saved sync keeps a checkpoint of your Tiger records from before it.'
                : 'Updates your Tiger shares, average costs and cash from a read-only connection. Nothing is saved until you confirm.'}
            </DialogDescription>
          </DialogHeader>
          {view === 'history' ? (
            <TigerSyncHistory onRestored={refreshPortfolio} />
          ) : (
            <div className="space-y-3">
              <p className="flex items-center gap-2 text-sm font-medium">
                {busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
                <span aria-hidden="true">{phase}</span>
                <DeferredStatus>{phase}</DeferredStatus>
              </p>
              {reading && (
                <p className="text-sm text-muted-foreground">
                  This takes about 20 seconds. FolioBuddy reads your holdings twice, so that a trade
                  during the read cannot slip through. Nothing is saved yet.
                </p>
              )}
              {preview && (
                <>
                  <p className="text-sm text-muted-foreground">
                    {preview.unchanged
                      ? 'Your Tiger shares, average costs and cash already match. Saving records this read as the latest check.'
                      : 'Tiger reports these differences from your saved records. Average cost becomes the average Tiger reports.'}
                  </p>
                  <SyncChangeList {...changes(preview)} />
                  <p className="text-xs text-muted-foreground">
                    Read from Tiger: {formatDateTime(preview.asOf)}. Save before{' '}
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
                      ? saved.unchanged
                        ? 'Shares, average costs and cash are unchanged. The latest Tiger read is saved.'
                        : 'Your Tiger records match the Tiger read you reviewed. Sync History can undo this sync.'
                      : 'The sync was saved, but a record changed again before FolioBuddy could check it. Review your Tiger holdings. Sync History can undo this sync.'}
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
                  FolioBuddy could not load the Tiger sync. Check your connection, then try again.
                </p>
              )}
            </div>
          )}
          {view === 'sync' && (
            <DialogFooter className="gap-2">
              {saved ? (
                <Button type="button" onClick={() => setOpen(false)}>
                  Done
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => void discard()}
                  >
                    {preview || reading ? 'Cancel' : 'Close'}
                  </Button>
                  {preview ? (
                    <Button type="button" disabled={saving} onClick={() => void save()}>
                      {saving ? 'Saving…' : preview.unchanged ? 'Save Check' : 'Save Changes'}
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
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
