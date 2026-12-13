import { daysUntil, type FlexTone } from './ibkrFlex';
import { formatDate } from './utils';

/**
 * Settings polls the status while a login waits for approval or a check runs. A login can
 * wait 10 minutes, so the poll is slow enough to stay well inside the API rate limit.
 */
export const TIGER_POLL_MS = 5_000;
/** Settings warns this many days before Tiger ends the access. */
export const TIGER_EXPIRY_WARNING_DAYS = 5;

type Note = { tone: FlexTone; text: string };

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Tiger's approval page opens only as an HTTPS link. Anything else is not shown. */
export function tigerApprovalLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function tigerExpiry(expiresOn: string | null | undefined, now = new Date()): Note | null {
  if (!expiresOn || !DATE_PATTERN.test(expiresOn)) return null;
  const days = daysUntil(expiresOn, now);
  // Local noon, so the date reads the same in every time zone.
  const date = formatDate(new Date(`${expiresOn}T12:00:00`));
  if (days < 0)
    return { tone: 'error', text: `Tiger's access ran out on ${date}. Reconnect Tiger.` };
  if (days === 0) return { tone: 'warning', text: 'Reconnect Tiger today to keep the access.' };
  if (days <= TIGER_EXPIRY_WARNING_DAYS)
    return {
      tone: 'warning',
      text: `Reconnect within ${days === 1 ? '1 day' : `${days} days`}, by ${date}, to keep the access.`,
    };
  return { tone: 'ok', text: `Reconnect by ${date}` };
}

/** What the last check found, keyed by the server's fixed result codes. */
const RESULTS: Record<string, Note> = {
  ok: { tone: 'ok', text: 'Connected. FolioBuddy read your Tiger account.' },
  'token-expired': { tone: 'error', text: "Tiger's access has run out. Reconnect Tiger." },
  'token-invalid': {
    tone: 'error',
    text: 'Tiger no longer accepts this connection. Reconnect Tiger.',
  },
  'not-read-only': {
    tone: 'error',
    text: 'FolioBuddy could not confirm that this connection is read-only, so it did not use it. Reconnect Tiger and approve read access only.',
  },
  forbidden: {
    tone: 'error',
    text: 'Tiger refused access for this connection. Check the account in Tiger.',
  },
  account: {
    tone: 'error',
    text: 'This connection no longer includes the linked account. Reconnect Tiger and select that account.',
  },
  changed: {
    tone: 'warning',
    text: 'Your Tiger holdings changed during the check. Check again in a moment.',
  },
  'rate-limited': {
    tone: 'warning',
    text: 'Tiger is limiting requests. Wait a few minutes, then check again.',
  },
  unavailable: { tone: 'warning', text: 'Tiger did not answer. Check again later.' },
  rejected: {
    tone: 'error',
    text: 'Tiger sent a reply FolioBuddy cannot read. Check again later.',
  },
  unsupported: {
    tone: 'error',
    text: 'FolioBuddy cannot read this account yet. It reads US and Singapore stocks and cash only, and refuses an account that holds anything else.',
  },
  'account-changed': {
    tone: 'error',
    text: 'Tiger answered for a different account. To connect another account, disconnect first.',
  },
  unreadable: {
    tone: 'error',
    text: 'FolioBuddy can no longer read the saved connection. Reconnect Tiger.',
  },
};

const UNKNOWN_RESULT: Note = { tone: 'error', text: 'The last check failed. Check again later.' };

export function tigerResult(result: string | null | undefined): Note | null {
  if (!result) return null;
  return RESULTS[result] ?? UNKNOWN_RESULT;
}

/** Why a login did not connect, keyed by the server's fixed codes. */
const LOGIN_FAILURES: Record<string, string> = {
  denied: 'The login was not approved on Tiger. Nothing was connected.',
  'login-expired': 'The code expired before it was approved. Start again.',
  'multiple-accounts':
    'The approval included more than one live account. Start again and select only the account FolioBuddy should read.',
  'no-account':
    'The approval included no live Tiger account. Start again and select the account FolioBuddy should read.',
  'account-changed':
    'The approval was for a different account than the linked one. To connect another account, disconnect first.',
  'not-read-only':
    'Tiger granted more than read access, so FolioBuddy cancelled the login. Start again and approve read access only.',
  forbidden: 'Tiger refused access for this login. Check the account in Tiger.',
  'rate-limited': 'Tiger is limiting login requests. Wait a few minutes, then start again.',
  unavailable: 'Tiger did not answer. Start again later.',
};

export function tigerLoginFailure(reason: string): string {
  return LOGIN_FAILURES[reason] ?? 'The Tiger login did not finish. Start again.';
}
