import { useId, useRef, useState, type FormEvent } from 'react';
import type { TigerLogin } from '@/lib/types';
import { formatTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';

interface TigerAccountPanelProps {
  login: Extract<TigerLogin, { state: 'choosing' }>;
  /** The account already linked, when this login is a reconnect. */
  linkedLast4?: string | null;
  connecting: boolean;
  cancelling: boolean;
  onChoose: (index: number) => void;
  onCancel: () => void;
}

/**
 * Tiger approved the login for several accounts. The owner chooses the one FolioBuddy
 * reads. Accounts show by their last 4 characters, and the choice names a position.
 */
export function TigerAccountPanel({
  login,
  linkedLast4,
  connecting,
  cancelling,
  onChoose,
  onCancel,
}: TigerAccountPanelProps) {
  const [selected, setSelected] = useState<number | null>(null);
  const [missing, setMissing] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);
  const name = useId();
  const errorId = useId();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (selected === null) {
      setMissing(true);
      firstRef.current?.focus();
      return;
    }
    onChoose(selected);
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-3">
      <fieldset className="space-y-2" aria-describedby={missing ? errorId : undefined}>
        <legend className="text-sm font-medium">
          Tiger approved more than one account. Choose the account FolioBuddy should read.
        </legend>
        {login.accounts.map((account, index) => (
          <label key={index} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-9">
            <input
              ref={index === 0 ? firstRef : undefined}
              type="radio"
              name={name}
              className="h-4 w-4 accent-primary"
              checked={selected === index}
              onChange={() => {
                setSelected(index);
                setMissing(false);
              }}
            />
            <span>
              Account ending <span className="font-mono">{account.last4}</span>
              {linkedLast4 === account.last4 && (
                <span className="text-muted-foreground"> (linked now)</span>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      {missing && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          Choose an account first.
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        FolioBuddy reads only the account you choose. Choose before {formatTime(login.expiresAt)},
        or FolioBuddy cancels the login.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={connecting || cancelling}>
          {connecting ? 'Connecting…' : 'Connect Account'}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={connecting || cancelling}
          onClick={onCancel}
        >
          {cancelling ? 'Cancelling…' : 'Cancel'}
        </Button>
      </div>
    </form>
  );
}
