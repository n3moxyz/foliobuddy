import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { toast } from '@/lib/toast';
import { api } from '@/lib/api';
import { captureAuthSession, isAuthSessionCurrent, type AuthSession } from '@/lib/authSession';
import { failureDescription } from '@/lib/mutationFeedback';
import {
  FLEX_CHECK_POLL_MS,
  FLEX_TONE_CLASS,
  IBKR_FLEX_QUERY_KEY,
  flexExpiry,
  flexResult,
  type FlexFormValues,
} from '@/lib/ibkrFlex';
import type { IbkrFlexStatus } from '@/lib/types';
import { formatDateTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { DeferredStatus } from '@/components/ui/deferred-status';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';
import { IBKR_REVIEW } from '@/components/portfolio/brokerAutoSync';
import { BrokerSyncSummary } from './BrokerSyncSummary';
import { FlexComparisons } from './FlexComparisons';
import { FlexSetupGuide, IbkrFlexForm, type Feedback } from './IbkrFlexForm';

/**
 * Settings → IBKR Flex Connection. Saves a read-only Flex token on the server, checks it
 * and disconnects it. The daily broker sync reads IBKR through this token. Its last result
 * and the saved syncs show under the connection.
 */
export function IbkrFlexSettings() {
  const client = useQueryClient();
  const status = useQuery({
    queryKey: IBKR_FLEX_QUERY_KEY,
    queryFn: api.getIbkrFlexStatus,
    // A check runs on the server for up to about a minute. Poll until it finishes.
    refetchInterval: (query) => (query.state.data?.testing ? FLEX_CHECK_POLL_MS : false),
  });
  // Each action shows its own error in this section, so the global toast stays quiet.
  // gcTime 0: the cache drops the mutation, and the token in its variables, once reset.
  const save = useMutation({
    meta: { showsOwnError: true },
    mutationFn: api.saveIbkrFlex,
    gcTime: 0,
  });
  const check = useMutation({ meta: { showsOwnError: true }, mutationFn: api.testIbkrFlex });
  const disconnect = useMutation({
    meta: { showsOwnError: true },
    mutationFn: api.disconnectIbkrFlex,
  });
  const [replacing, setReplacing] = useState(false);
  const [saveError, setSaveError] = useState<Feedback | null>(null);
  const [error, setError] = useState<Feedback | null>(null);

  // A status read that started before a change can land after it and undo it. Polling
  // depends on `testing`, so a stale read could stop it for good. Each change cancels reads
  // in flight before it starts and again before it stores its own answer, then reads the
  // server once more.
  const cancelReads = () => client.cancelQueries({ queryKey: IBKR_FLEX_QUERY_KEY });
  async function publish(next: IbkrFlexStatus) {
    await cancelReads();
    client.setQueryData(IBKR_FLEX_QUERY_KEY, next);
    void client.invalidateQueries({ queryKey: IBKR_FLEX_QUERY_KEY });
  }

  async function startCheck(session: AuthSession) {
    try {
      await cancelReads();
      const next = await check.mutateAsync();
      if (isAuthSessionCurrent(session)) await publish(next);
    } catch (cause) {
      if (!isAuthSessionCurrent(session)) return;
      setError({ title: "Couldn't start the check", description: failureDescription(cause) });
    }
  }

  async function submit(values: FlexFormValues) {
    const session = captureAuthSession();
    setSaveError(null);
    setError(null);
    try {
      await cancelReads();
      const next = await save.mutateAsync(values);
      if (!isAuthSessionCurrent(session)) return;
      await publish(next);
      setReplacing(false);
      toast.success('IBKR Flex token saved');
    } catch (cause) {
      if (!isAuthSessionCurrent(session)) return;
      setSaveError({ title: "Couldn't save the token", description: failureDescription(cause) });
      return;
    } finally {
      // The mutation's variables hold the token. Reset lets the cache drop it.
      save.reset();
    }
    await startCheck(session);
  }

  async function runCheck() {
    setError(null);
    await startCheck(captureAuthSession());
  }

  async function removeToken() {
    const session = captureAuthSession();
    setError(null);
    try {
      await cancelReads();
      await disconnect.mutateAsync();
      if (!isAuthSessionCurrent(session)) return;
      await publish({ available: true, connected: false, testing: false });
      setReplacing(false);
      toast.success('IBKR Flex disconnected');
    } catch (cause) {
      if (!isAuthSessionCurrent(session)) return;
      setError({ title: "Couldn't disconnect IBKR Flex", description: failureDescription(cause) });
    }
  }

  const data = status.data;
  // The server queues one check per user. A token saved while a check runs would never be
  // checked (that check's result is dropped for the old token), so saving waits.
  const checkRunning = !!data?.testing || check.isPending;
  return (
    <section aria-labelledby="ibkr-flex-heading" className="space-y-3">
      <div>
        <h2 id="ibkr-flex-heading" className="text-base font-semibold">
          IBKR Flex Connection
        </h2>
        <p className="text-sm text-muted-foreground">
          Connect a read-only IBKR Flex token, so FolioBuddy can read your IBKR account without a
          Mac. FolioBuddy then syncs IBKR once a day. It saves routine changes to your IBKR shares,
          average costs and cash by itself. Anything else waits for your review on the IBKR group in
          Portfolio.
        </p>
      </div>
      {status.isPending ? (
        <p className="text-sm text-muted-foreground">
          <span aria-hidden="true">Loading connection…</span>
          <DeferredStatus>Loading connection…</DeferredStatus>
        </p>
      ) : !data ? null : !data.available ? (
        <p className="text-sm text-muted-foreground">
          IBKR Flex connections are not available on this server.
        </p>
      ) : data.connected && !replacing ? (
        <ConnectedFlex
          status={data}
          checkRunning={checkRunning}
          disconnecting={disconnect.isPending}
          onCheck={() => void runCheck()}
          onReplace={() => {
            setError(null);
            setSaveError(null);
            setReplacing(true);
          }}
          onDisconnect={removeToken}
        />
      ) : (
        <IbkrFlexForm
          replacing={replacing}
          saving={save.isPending}
          checkRunning={checkRunning}
          error={saveError}
          onSubmit={(values) => void submit(values)}
          onCancel={
            replacing
              ? () => {
                  setSaveError(null);
                  setReplacing(false);
                }
              : undefined
          }
        />
      )}
      {status.isError && (
        <QueryErrorNotice
          subject="your IBKR Flex connection"
          hasData={!!data}
          retrying={status.isFetching}
          onRetry={() => void status.refetch()}
        />
      )}
      {data?.connected && !replacing && <FlexComparisons checkRunning={checkRunning} />}
      {data?.connected && !replacing && <BrokerSyncSummary review={IBKR_REVIEW} />}
      {data?.available && <FlexSetupGuide />}
      {error && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p className="font-medium">{error.title}</p>
          <p>{error.description}</p>
        </div>
      )}
    </section>
  );
}

interface ConnectedFlexProps {
  status: IbkrFlexStatus;
  checkRunning: boolean;
  disconnecting: boolean;
  onCheck: () => void;
  onReplace: () => void;
  onDisconnect: () => Promise<void>;
}

function ConnectedFlex({
  status,
  checkRunning,
  disconnecting,
  onCheck,
  onReplace,
  onDisconnect,
}: ConnectedFlexProps) {
  const [confirming, setConfirming] = useState(false);
  // The trigger and the confirm row replace each other, so focus must follow the swap.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const focusAfterSwap = useRef(false);
  useEffect(() => {
    if (!focusAfterSwap.current) return;
    focusAfterSwap.current = false;
    (confirming ? cancelRef : triggerRef).current?.focus();
  }, [confirming]);

  const swap = (next: boolean) => {
    focusAfterSwap.current = true;
    setConfirming(next);
  };
  const running = checkRunning;
  const expiry = flexExpiry(status.expiresOn);
  const result = flexResult(status.lastResult);

  return (
    <div className="space-y-3">
      <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Token</dt>
        <dd>
          ending <span className="font-mono">{status.tokenLast4}</span>
        </dd>
        <dt className="text-muted-foreground">Account</dt>
        <dd>
          {status.accountIdLast4 ? (
            <>
              ending <span className="font-mono">{status.accountIdLast4}</span>
            </>
          ) : (
            'Linked after the first successful check'
          )}
        </dd>
        {expiry && (
          <>
            <dt className="text-muted-foreground">Expiry</dt>
            <dd className={FLEX_TONE_CLASS[expiry.tone]}>{expiry.text}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Last check</dt>
        <dd>
          <span role="status" className={running ? '' : FLEX_TONE_CLASS[result?.tone ?? 'ok']}>
            {running
              ? 'Checking with IBKR… This can take up to a minute.'
              : (result?.text ?? 'Not checked yet')}
          </span>
          {!running && status.lastResultAt && (
            <span className="block text-xs text-muted-foreground">
              {formatDateTime(status.lastResultAt)}
            </span>
          )}
        </dd>
      </dl>
      {confirming ? (
        <div className="space-y-2">
          <p className="text-sm">
            Disconnect IBKR Flex? FolioBuddy deletes the saved token and its account link. The token
            keeps working in IBKR until it expires. To cancel it sooner, generate a new token in
            IBKR.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={disconnecting}
              onClick={() => void onDisconnect()}
            >
              {disconnecting ? 'Disconnecting…' : 'Disconnect'}
            </Button>
            <Button
              ref={cancelRef}
              variant="ghost"
              size="sm"
              disabled={disconnecting}
              onClick={() => swap(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            aria-disabled={running}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => {
              if (!running) onCheck();
            }}
          >
            <RefreshCw
              aria-hidden="true"
              className={`mr-1 h-4 w-4 ${running ? 'animate-spin' : ''}`}
            />
            {running ? 'Checking…' : 'Check Connection'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-disabled={running}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={() => {
              if (!running) onReplace();
            }}
          >
            Replace Token
          </Button>
          <Button ref={triggerRef} variant="outline" size="sm" onClick={() => swap(true)}>
            Disconnect
          </Button>
        </div>
      )}
    </div>
  );
}
