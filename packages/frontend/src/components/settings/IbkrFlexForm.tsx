import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  normalizeFlexForm,
  validateFlexForm,
  type FlexField,
  type FlexFormErrors,
  type FlexFormValues,
} from '@/lib/ibkrFlex';

export interface Feedback {
  title: string;
  description: string;
}

// DOM order, so the first invalid field receives focus.
const FIELD_IDS: Record<FlexField, string> = {
  token: 'ibkr-flex-token',
  queryId: 'ibkr-flex-query-id',
  expiresOn: 'ibkr-flex-expires-on',
};
const FIELD_ORDER: FlexField[] = ['token', 'queryId', 'expiresOn'];
const EMPTY: FlexFormValues = { token: '', queryId: '', expiresOn: '' };

function localToday(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function describedBy(field: FlexField, errors: FlexFormErrors): string {
  const hint = `${FIELD_IDS[field]}-hint`;
  return errors[field] ? `${FIELD_IDS[field]}-error ${hint}` : hint;
}

function FieldError({ field, errors }: { field: FlexField; errors: FlexFormErrors }) {
  if (!errors[field]) return null;
  return (
    <p id={`${FIELD_IDS[field]}-error`} role="alert" className="text-xs text-destructive">
      {errors[field]}
    </p>
  );
}

interface IbkrFlexFormProps {
  /** A token is already saved, so this one replaces it. */
  replacing: boolean;
  saving: boolean;
  /** A check is still running on the server. Saving now would leave the new token unchecked. */
  checkRunning: boolean;
  error: Feedback | null;
  onSubmit: (values: FlexFormValues) => void;
  onCancel?: () => void;
}

/**
 * Collects a Flex token, query ID and expiry. The token lives only in this form's state,
 * which unmounts after a save. Password managers and Sentry session replays skip it.
 */
export function IbkrFlexForm({
  replacing,
  saving,
  checkRunning,
  error,
  onSubmit,
  onCancel,
}: IbkrFlexFormProps) {
  const [values, setValues] = useState<FlexFormValues>(EMPTY);
  const [errors, setErrors] = useState<FlexFormErrors>({});

  const change = (field: FlexField) => (event: ChangeEvent<HTMLInputElement>) => {
    const { value } = event.target;
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || checkRunning) return;
    const next = normalizeFlexForm(values);
    const found = validateFlexForm(next);
    setErrors(found);
    const first = FIELD_ORDER.find((field) => found[field]);
    if (first) {
      document.getElementById(FIELD_IDS[first])?.focus();
      return;
    }
    onSubmit(next);
  }

  return (
    <form noValidate onSubmit={submit} className="max-w-md space-y-4">
      {replacing && (
        <p className="text-sm text-muted-foreground">
          The new token must read the same IBKR account. To connect another account, disconnect
          first.
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={FIELD_IDS.token}>Flex Token</Label>
        <Input
          id={FIELD_IDS.token}
          type="password"
          value={values.token}
          onChange={change('token')}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-sentry-mask
          aria-invalid={errors.token ? true : undefined}
          aria-describedby={describedBy('token', errors)}
        />
        <FieldError field="token" errors={errors} />
        <p id={`${FIELD_IDS.token}-hint`} className="text-xs text-muted-foreground">
          FolioBuddy stores it encrypted and never shows it again.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={FIELD_IDS.queryId}>Query ID</Label>
        <Input
          id={FIELD_IDS.queryId}
          inputMode="numeric"
          value={values.queryId}
          onChange={change('queryId')}
          autoComplete="off"
          aria-invalid={errors.queryId ? true : undefined}
          aria-describedby={describedBy('queryId', errors)}
        />
        <FieldError field="queryId" errors={errors} />
        <p id={`${FIELD_IDS.queryId}-hint`} className="text-xs text-muted-foreground">
          Digits only, shown next to the query in IBKR.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={FIELD_IDS.expiresOn}>Token Expiry</Label>
        <Input
          id={FIELD_IDS.expiresOn}
          type="date"
          min={localToday()}
          value={values.expiresOn}
          onChange={change('expiresOn')}
          className="sm:w-48"
          aria-invalid={errors.expiresOn ? true : undefined}
          aria-describedby={describedBy('expiresOn', errors)}
        />
        <FieldError field="expiresOn" errors={errors} />
        <p id={`${FIELD_IDS.expiresOn}-hint`} className="text-xs text-muted-foreground">
          The expiry date that IBKR shows for the token.
        </p>
      </div>
      {checkRunning && (
        <p role="status" className="text-sm text-muted-foreground">
          A connection check is still running. You can save once it finishes.
        </p>
      )}
      {error && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p className="font-medium">{error.title}</p>
          <p>{error.description}</p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          aria-disabled={saving || checkRunning}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save and Check'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** The IBKR steps. The connector refuses a report from any other query shape. */
export function FlexSetupGuide() {
  return (
    <details className="rounded-md border px-3 text-sm">
      <summary className="cursor-pointer rounded-sm py-2.5 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        How to get a token
      </summary>
      <ol className="list-decimal space-y-2 pb-3 pl-5 text-muted-foreground">
        <li>In IBKR Client Portal, open Performance &amp; Reports, then Flex Queries.</li>
        <li>
          Create an Activity Flex Query in XML with only these sections: Account Information
          (Account ID and Currency are enough), Cash Report (Base Currency Summary and Currency
          Breakout), Open Positions (Summary), Trades (Execution) and Currency Rates.
        </li>
        <li>
          Set the period to Last 365 Calendar Days, the date format to yyyyMMdd, the time format to
          HHmmss and the date/time separator to a semicolon (;).
        </li>
        <li>Save the query and copy its query ID.</li>
        <li>
          Under Flex Web Service Configuration, generate a token. Pick a lifetime of 3 months or
          less, and leave the IP restriction empty.
        </li>
        <li>
          Paste the token here straight away, with the expiry date that IBKR shows. Do not paste it
          anywhere else.
        </li>
      </ol>
    </details>
  );
}
