import { useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { FLEX_TONE_CLASS } from '@/lib/ibkrFlex';
import { tigerApprovalLink, tigerExpiry, tigerResult } from '@/lib/tiger';
import type { TigerLogin, TigerStatus } from '@/lib/types';
import { formatDateTime, formatTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';

const WAITING_CLASS = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

interface TigerLoginPanelProps {
  login: Extract<TigerLogin, { state: 'pending' }>;
  cancelling: boolean;
  onCancel: () => void;
}

/** The steps the owner follows on Tiger's site while the server waits for the approval. */
export function TigerLoginPanel({ login, cancelling, onCancel }: TigerLoginPanelProps) {
  const link = tigerApprovalLink(login.verificationUri);
  return (
    <div className="space-y-3">
      <ol className="list-decimal space-y-1.5 pl-5 text-sm">
        <li>Sign in to Tiger in this browser first. Tiger loses the code if you sign in later.</li>
        <li>
          {link ? (
            <a
              href={link}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
            >
              Open Tiger&rsquo;s approval page
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : (
            'Open the device approval page on Tiger’s site.'
          )}{' '}
          and check that it shows this code:{' '}
          <span className="font-mono font-semibold tracking-wider">{login.userCode}</span>
        </li>
        <li>Select the account FolioBuddy should read.</li>
        <li>
          Check that the page lists read access only, with no trading permission. Then approve.
        </li>
      </ol>
      <p role="status" className="text-sm text-muted-foreground">
        Waiting for your approval on Tiger… The code works until {formatTime(login.expiresAt)}.
      </p>
      <Button variant="outline" size="sm" disabled={cancelling} onClick={onCancel}>
        {cancelling ? 'Cancelling…' : 'Cancel'}
      </Button>
    </div>
  );
}

interface ConnectedTigerProps {
  status: TigerStatus;
  checkRunning: boolean;
  starting: boolean;
  disconnecting: boolean;
  /** False when the server limits connecting to the owner and this user is not the owner. */
  canReconnect?: boolean;
  onCheck: () => void;
  onReconnect: () => void;
  onDisconnect: () => Promise<void>;
}

export function ConnectedTiger({
  status,
  checkRunning: running,
  starting,
  disconnecting,
  canReconnect = true,
  onCheck,
  onReconnect,
  onDisconnect,
}: ConnectedTigerProps) {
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
  const expiry = tigerExpiry(status.expiresOn);
  const result = tigerResult(status.lastResult);
  // A reconnect waits for a running check: the server refuses a login while one runs.
  const reconnectWaiting = running || starting;

  return (
    <div className="space-y-3">
      <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Account</dt>
        <dd>
          ending <span className="font-mono">{status.accountIdLast4}</span>
        </dd>
        <dt className="text-muted-foreground">Access</dt>
        <dd>Read-only. FolioBuddy cannot trade or move money.</dd>
        {expiry && (
          <>
            <dt className="text-muted-foreground">Renewal</dt>
            <dd className={FLEX_TONE_CLASS[expiry.tone]}>{expiry.text}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Last check</dt>
        <dd>
          <span role="status" className={running ? '' : FLEX_TONE_CLASS[result?.tone ?? 'ok']}>
            {running ? 'Checking with Tiger…' : (result?.text ?? 'Not checked yet')}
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
            Disconnect Tiger? FolioBuddy deletes the saved connection and asks Tiger to cancel its
            access.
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
            className={WAITING_CLASS}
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
          {canReconnect && (
            <Button
              variant="outline"
              size="sm"
              aria-disabled={reconnectWaiting}
              className={WAITING_CLASS}
              onClick={() => {
                if (!reconnectWaiting) onReconnect();
              }}
            >
              {starting ? 'Starting…' : 'Reconnect'}
            </Button>
          )}
          <Button ref={triggerRef} variant="outline" size="sm" onClick={() => swap(true)}>
            Disconnect
          </Button>
        </div>
      )}
      {!canReconnect && (
        <p className="text-sm text-muted-foreground">
          Reconnecting and syncing Tiger is limited to the FolioBuddy owner for now. You can still
          check or disconnect this connection.
        </p>
      )}
    </div>
  );
}
