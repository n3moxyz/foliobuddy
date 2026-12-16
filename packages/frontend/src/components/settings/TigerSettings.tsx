import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { api } from '@/lib/api';
import { captureAuthSession, isAuthSessionCurrent } from '@/lib/authSession';
import { failureDescription } from '@/lib/mutationFeedback';
import { TIGER_POLL_MS, TIGER_QUERY_KEY, tigerLoginFailure } from '@/lib/tiger';
import type { TigerStatus } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { DeferredStatus } from '@/components/ui/deferred-status';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';
import type { Feedback } from './IbkrFlexForm';
import { TIGER_REVIEW } from '@/components/portfolio/brokerAutoSync';
import { BrokerSyncSummary } from './BrokerSyncSummary';
import { TigerAccountPanel } from './TigerAccountPanel';
import { ConnectedTiger, TigerLoginPanel } from './TigerPanels';

const TIGER_OWNER_ONLY =
  'Connecting Tiger is limited to the FolioBuddy owner for now. Your account cannot connect Tiger yet.';

const NOT_REVOKED =
  'FolioBuddy deleted the saved connection, but Tiger did not confirm that it cancelled the access. In Tiger, open Authorized Applications and remove FolioBuddy.';

/**
 * Settings → Tiger Connection. The owner approves read-only access on Tiger's site (a device
 * login), and the server keeps the encrypted refresh token. No token passes through the
 * browser. The daily broker sync reads Tiger through this connection. Its last result and
 * the saved syncs show under the connection.
 * The server limits connecting to the owner for now (`canConnect`).
 */
export function TigerSettings() {
  const client = useQueryClient();
  const status = useQuery({
    queryKey: TIGER_QUERY_KEY,
    queryFn: api.getTigerStatus,
    // The server waits for the approval or the account choice, or runs a check. Poll until
    // it finishes.
    refetchInterval: ({ state: { data } }) =>
      data?.testing || data?.login?.state === 'pending' || data?.login?.state === 'choosing'
        ? TIGER_POLL_MS
        : false,
    // The owner approves in another tab, and the poll pauses while this tab is hidden.
    // Read once on the way back, so the result shows at once.
    refetchOnWindowFocus: true,
  });
  // Each action shows its own error in this section, so the global toast stays quiet.
  const start = useMutation({ meta: { showsOwnError: true }, mutationFn: api.startTigerLogin });
  const choose = useMutation({
    meta: { showsOwnError: true },
    mutationFn: (choice: { choiceId: string; index: number }) =>
      api.chooseTigerAccount(choice.choiceId, choice.index),
  });
  const cancel = useMutation({ meta: { showsOwnError: true }, mutationFn: api.cancelTigerLogin });
  const check = useMutation({ meta: { showsOwnError: true }, mutationFn: api.testTiger });
  const disconnect = useMutation({
    meta: { showsOwnError: true },
    mutationFn: api.disconnectTiger,
  });
  const [error, setError] = useState<Feedback | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // A status read that started before a change can land after it and undo it. Polling
  // depends on the status, so a stale read could stop it for good. Each change cancels
  // reads in flight, stores its own answer, then reads the server once more.
  const cancelReads = () => client.cancelQueries({ queryKey: TIGER_QUERY_KEY });
  async function publish(next: TigerStatus | undefined) {
    await cancelReads();
    if (next) client.setQueryData(TIGER_QUERY_KEY, next);
    void client.invalidateQueries({ queryKey: TIGER_QUERY_KEY });
  }

  /** Runs one change, then shows its answer or its error in this section. */
  async function change<T>(
    title: string,
    run: () => Promise<T>,
    next: (answer: T) => TigerStatus | undefined
  ): Promise<T | undefined> {
    const session = captureAuthSession();
    setError(null);
    setNotice(null);
    try {
      await cancelReads();
      const answer = await run();
      if (!isAuthSessionCurrent(session)) return undefined;
      await publish(next(answer));
      return answer;
    } catch (cause) {
      if (isAuthSessionCurrent(session))
        setError({ title, description: failureDescription(cause) });
      return undefined;
    }
  }

  const startLogin = () =>
    change(
      "Couldn't start the Tiger login",
      () => start.mutateAsync(),
      (answer) => answer
    );
  const chooseAccount = (choiceId: string, index: number) =>
    change(
      "Couldn't connect the account",
      () => choose.mutateAsync({ choiceId, index }),
      (answer) => answer
    );
  const cancelLogin = () =>
    change(
      "Couldn't cancel the Tiger login",
      () => cancel.mutateAsync(),
      () => undefined
    );
  const runCheck = () =>
    change(
      "Couldn't start the check",
      () => check.mutateAsync(),
      (answer) => answer
    );
  async function removeConnection() {
    const answer = await change(
      "Couldn't disconnect Tiger",
      () => disconnect.mutateAsync(),
      (): TigerStatus => ({ available: true, connected: false, testing: false, login: null })
    );
    if (!answer) return;
    if (answer.revoked) toast.success('Tiger disconnected');
    else setNotice(NOT_REVOKED);
  }

  const data = status.data;
  const login = data?.login ?? null;
  const checkRunning = !!data?.testing || check.isPending;
  return (
    <section aria-labelledby="tiger-heading" className="space-y-3">
      <div>
        <h2 id="tiger-heading" className="text-base font-semibold">
          Tiger Connection
        </h2>
        <p className="text-sm text-muted-foreground">
          Give FolioBuddy read-only access to your Tiger Brokers account. You approve it on
          Tiger&rsquo;s site, and FolioBuddy never sees your Tiger password. FolioBuddy then syncs
          Tiger once a day. It saves routine changes to your Tiger shares, average costs and cash by
          itself. Anything else waits for your review on the Tiger group in Portfolio.
        </p>
      </div>
      {status.isPending ? (
        <p className="text-sm text-muted-foreground">
          <span aria-hidden="true">Loading connection…</span>
          <DeferredStatus>Loading connection…</DeferredStatus>
        </p>
      ) : !data ? null : !data.available ? (
        <p className="text-sm text-muted-foreground">
          Tiger connections are not available on this server.
        </p>
      ) : login?.state === 'pending' ? (
        <TigerLoginPanel
          login={login}
          cancelling={cancel.isPending}
          onCancel={() => void cancelLogin()}
        />
      ) : login?.state === 'choosing' ? (
        <TigerAccountPanel
          // A new login offers a new list, so the choice starts again.
          key={login.choiceId}
          login={login}
          linkedLast4={data.connected ? data.accountIdLast4 : null}
          connecting={choose.isPending}
          cancelling={cancel.isPending}
          onChoose={(index) => void chooseAccount(login.choiceId, index)}
          onCancel={() => void cancelLogin()}
        />
      ) : data.connected ? (
        <ConnectedTiger
          status={data}
          checkRunning={checkRunning}
          starting={start.isPending}
          disconnecting={disconnect.isPending}
          onCheck={() => void runCheck()}
          canReconnect={data.canConnect !== false}
          onReconnect={() => void startLogin()}
          onDisconnect={removeConnection}
        />
      ) : data.canConnect === false ? (
        <p className="text-sm text-muted-foreground">{TIGER_OWNER_ONLY}</p>
      ) : (
        <Button size="sm" disabled={start.isPending} onClick={() => void startLogin()}>
          {start.isPending ? 'Starting…' : 'Connect Tiger'}
        </Button>
      )}
      {data?.connected && data.canConnect !== false && (!login || login.state === 'failed') && (
        <BrokerSyncSummary review={TIGER_REVIEW} />
      )}
      {login?.state === 'failed' && !start.isPending && (
        <p role="alert" className="text-sm text-destructive">
          {tigerLoginFailure(login.reason)}
        </p>
      )}
      {status.isError && (
        <QueryErrorNotice
          subject="your Tiger connection"
          hasData={!!data}
          retrying={status.isFetching}
          onRetry={() => void status.refetch()}
        />
      )}
      {notice && (
        <p role="status" className="text-sm text-warning">
          {notice}
        </p>
      )}
      {error && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p className="font-medium">{error.title}</p>
          <p>{error.description}</p>
        </div>
      )}
    </section>
  );
}
