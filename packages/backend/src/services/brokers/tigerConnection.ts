import { logger } from '../../lib/logger.js';
import { brokerKeyring, type BrokerKeyring } from './credentialCrypto.js';
import {
  deleteTigerCredential,
  fetchStoredTigerSnapshot,
  saveTigerCredential,
} from './credentialStore.js';
import { tigerJobQueue } from './flexJobQueue.js';
import {
  pollTigerDeviceToken,
  refreshTigerGrant,
  revokeTigerRefreshToken,
  startTigerDeviceLogin,
  tigerClientId,
  TIGER_REFRESH_LIFETIME_MS,
  type TigerGrant,
} from './tigerAuth.js';
import { TigerLoginManager, type TigerLoginOutcome } from './tigerLogin.js';
import { listTigerLiveAccounts, tigerOAuthConnector } from './tigerOAuth.js';

/**
 * Connects the Tiger device login, the credential store and the Tiger connector.
 * Phase 3 step 2: connect, check and disconnect. Nothing here changes the portfolio.
 */

/**
 * One Tiger check: refreshes the access token, reads one snapshot and records the result
 * code. The snapshot itself is dropped. Run it only through the Tiger job queue.
 */
export async function checkTiger(userId: string, keyring: BrokerKeyring): Promise<void> {
  const clientId = tigerClientId();
  if (!clientId) return;
  await fetchStoredTigerSnapshot(userId, keyring, {
    refresh: (refreshToken) => refreshTigerGrant(clientId, refreshToken),
    revoke: (refreshToken) => revokeTigerRefreshToken(clientId, refreshToken),
    connector: tigerOAuthConnector,
  });
}

/** The most live accounts one login may offer for the owner's choice. */
export const MAX_TIGER_ACCOUNT_CHOICES = 20;

/**
 * Saves an approved login, bound to one live universal account. Without `account` it binds
 * the only live account the login covers. When the login covers several, it saves nothing
 * and answers with them, and the owner chooses one in Settings. `account` is that choice:
 * it comes from the list this function answered with, never from a request.
 */
export async function completeTigerLogin(
  userId: string,
  grant: TigerGrant,
  current: () => boolean = () => true,
  account?: string
): Promise<TigerLoginOutcome> {
  const keyring = brokerKeyring();
  const clientId = tigerClientId();
  if (!keyring || !clientId) return 'error';
  const accounts =
    account === undefined
      ? [...new Set(await listTigerLiveAccounts(grant.accessToken))]
      : [account];
  if (accounts.length === 0) return 'no-account';
  // More than the route lets the owner choose from. No real login looks like this.
  if (accounts.length > MAX_TIGER_ACCOUNT_CHOICES) return 'rejected';
  if (accounts.length > 1) return { accounts };
  // The gateway call can take a while. A login cancelled meanwhile is not saved.
  if (!current()) return 'cancelled';
  const saved = await saveTigerCredential(
    userId,
    {
      refreshToken: grant.refreshToken,
      account: accounts[0],
      expiresAt: new Date(Date.now() + (grant.refreshLifetimeMs ?? TIGER_REFRESH_LIFETIME_MS)),
    },
    keyring,
    // A reconnect replaces the refresh token. The old one is revoked, not left to expire.
    (refreshToken) => revokeTigerRefreshToken(clientId, refreshToken)
  );
  if (saved === 'account-changed') return 'account-changed';
  // Check the new connection at once. A full queue only delays it: the owner can check later.
  if (tigerJobQueue.enqueue(userId, () => checkTiger(userId, keyring)) === 'full')
    logger.warn('Tiger check not queued after login: the queue is full');
  return 'ok';
}

export const tigerLogins = new TigerLoginManager({
  start: (clientId) => startTigerDeviceLogin(clientId),
  poll: (login, clientId) => pollTigerDeviceToken(login, clientId),
  complete: completeTigerLogin,
  revoke: (clientId, refreshToken) => revokeTigerRefreshToken(clientId, refreshToken),
  clock: {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
});

/** One user queues at most one manual check in this time: a check makes about 15 Tiger calls. */
export const TIGER_CHECK_COOLDOWN_MS = 30_000;
const lastCheck = new Map<string, number>();

/** True when the user may queue a manual check now. Records the check when it may. */
export function allowTigerCheck(userId: string, now = Date.now()): boolean {
  for (const [id, at] of lastCheck) if (now - at >= TIGER_CHECK_COOLDOWN_MS) lastCheck.delete(id);
  if (lastCheck.has(userId)) return false;
  lastCheck.set(userId, now);
  return true;
}

/** For tests. */
export const resetTigerCheckCooldown = () => lastCheck.clear();

/** Stops any login in progress, deletes the saved credential and revokes it at Tiger. */
export async function disconnectTiger(
  userId: string,
  keyring: BrokerKeyring
): Promise<{ deleted: boolean; revoked: boolean }> {
  // Waits for a save already in flight, so the delete below removes what it saved.
  await tigerLogins.cancel(userId);
  const clientId = tigerClientId();
  return deleteTigerCredential(userId, keyring, (refreshToken) =>
    clientId ? revokeTigerRefreshToken(clientId, refreshToken) : Promise.resolve(false)
  );
}
