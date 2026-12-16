import { formatDate } from './utils';

/** Same shapes the server checks (`ibkrFlexCredentialSchema`), so the UI matches its 400s. */
const TOKEN_PATTERN = /^[A-Za-z0-9]{8,128}$/;
const QUERY_ID_PATTERN = /^\d{1,20}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** Settings polls the status while a check runs. One Flex fetch takes up to about 75 s. */
export const FLEX_CHECK_POLL_MS = 2_000;

/** The IBKR Flex connection status. Settings and the IBKR broker group share it. */
export const IBKR_FLEX_QUERY_KEY = ['brokers', 'ibkr-flex'] as const;
/** Settings warns this many days before the token expires. */
export const FLEX_EXPIRY_WARNING_DAYS = 14;

export type FlexField = 'token' | 'queryId' | 'expiresOn';
export type FlexFormValues = Record<FlexField, string>;
export type FlexFormErrors = Partial<Record<FlexField, string>>;

/** Copying from IBKR can bring spaces or a line break with the token. */
export function normalizeFlexForm(values: FlexFormValues): FlexFormValues {
  return {
    token: values.token.replace(/\s+/g, ''),
    queryId: values.queryId.trim(),
    expiresOn: values.expiresOn.trim(),
  };
}

/** Field errors in form order. The messages never repeat the value. */
export function validateFlexForm(values: FlexFormValues): FlexFormErrors {
  const errors: FlexFormErrors = {};
  if (!values.token) errors.token = 'Paste the Flex token from IBKR.';
  else if (!TOKEN_PATTERN.test(values.token))
    errors.token = 'A Flex token is 8 to 128 letters and digits. Copy it again from IBKR.';
  if (!values.queryId) errors.queryId = 'Enter the query ID from IBKR.';
  else if (!QUERY_ID_PATTERN.test(values.queryId)) errors.queryId = 'A query ID is digits only.';
  if (!DATE_PATTERN.test(values.expiresOn)) errors.expiresOn = 'Enter the expiry date.';
  return errors;
}

/** Whole days from the viewer's local today to a `YYYY-MM-DD` date. */
export function daysUntil(dateOnly: string, now = new Date()): number {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((Date.UTC(year, month - 1, day) - today) / DAY_MS);
}

/** Local noon, so the date reads the same in every time zone. */
function formatDateOnly(dateOnly: string): string {
  return formatDate(new Date(`${dateOnly}T12:00:00`));
}

export type FlexTone = 'ok' | 'warning' | 'error';

export function flexExpiry(
  expiresOn: string | null | undefined,
  now = new Date()
): { tone: FlexTone; text: string } | null {
  if (!expiresOn || !DATE_PATTERN.test(expiresOn)) return null;
  const days = daysUntil(expiresOn, now);
  const date = formatDateOnly(expiresOn);
  if (days < 0)
    return { tone: 'error', text: `Expired on ${date}. Create a new token in IBKR and save it.` };
  if (days === 0)
    return { tone: 'warning', text: 'Expires today. Create a new token in IBKR and save it.' };
  if (days <= FLEX_EXPIRY_WARNING_DAYS)
    return {
      tone: 'warning',
      text: `Expires in ${days === 1 ? '1 day' : `${days} days`}, on ${date}. Create a new token in IBKR before then.`,
    };
  return { tone: 'ok', text: `Expires on ${date}` };
}

/** What the last check found, keyed by the server's fixed result codes. */
const RESULTS: Record<string, { tone: FlexTone; text: string }> = {
  ok: { tone: 'ok', text: 'Connected. FolioBuddy read your IBKR report.' },
  'token-expired': {
    tone: 'error',
    text: 'IBKR says this token has expired. Create a new token in IBKR and save it.',
  },
  'token-invalid': {
    tone: 'error',
    text: 'IBKR does not recognise this token. Copy it again, or create a new one. A new token cancels the old one.',
  },
  'ip-changed': {
    tone: 'error',
    text: "IBKR refused the request because of the token's IP restriction. Create a new token with no IP restriction.",
  },
  'query-invalid': {
    tone: 'error',
    text: 'IBKR does not recognise this query ID. Check the ID next to the query in IBKR.',
  },
  'rate-limited': {
    tone: 'warning',
    text: 'IBKR is limiting requests for this token. Wait a few minutes, then check again.',
  },
  unavailable: {
    tone: 'warning',
    text: 'The IBKR report service did not answer. Check again later.',
  },
  rejected: {
    tone: 'error',
    text: 'IBKR refused the request. Check again later, or create a new token.',
  },
  unsupported: {
    tone: 'error',
    text: 'FolioBuddy cannot use this report. Check the query settings in "How to get a token". FolioBuddy also refuses a report that holds anything other than long stocks.',
  },
  'account-changed': {
    tone: 'error',
    text: 'This token reads a different IBKR account. To connect another account, disconnect first.',
  },
  unreadable: {
    tone: 'error',
    text: 'FolioBuddy can no longer read the saved token. Save the token again.',
  },
};

const UNKNOWN_RESULT = {
  tone: 'error' as const,
  text: 'The last check failed. Check again later.',
};

export function flexResult(
  result: string | null | undefined
): { tone: FlexTone; text: string } | null {
  if (!result) return null;
  return RESULTS[result] ?? UNKNOWN_RESULT;
}

/** P&L colours stay for money, so a good result uses the normal text colour. */
export const FLEX_TONE_CLASS: Record<FlexTone, string> = {
  ok: 'text-foreground',
  warning: 'text-warning',
  error: 'text-destructive',
};

// A Flex report closes at 23:59:59 US/Eastern. In Asia that instant is already the next
// day, so the report's own date must be read in New York.
const REPORT_DATE = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'America/New_York',
});

export function flexReportDate(flexAsOf: string): string {
  return REPORT_DATE.format(new Date(flexAsOf));
}
