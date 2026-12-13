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
import { TigerLoginManager, type TigerLoginFailure } from './tigerLogin.js';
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

/**
 * Saves an approved login. The login must cover exactly one live universal account, which
 * the owner picks on Tiger's consent screen. That account is bound to the credential.
 */
export async function completeTigerLogin(
  userId: string,
  grant: TigerGrant
): Promise<'ok' | TigerLoginFailure> {
  const keyring = brokerKeyring();
  if (!keyring) return 'error';
  const accounts = await listTigerLiveAccounts(grant.accessToken);
  if (accounts.length === 0) return 'no-account';
  if (accounts.length > 1) return 'multiple-accounts';
  const saved = await saveTigerCredential(
    userId,
    {
      refreshToken: grant.refreshToken,
      account: accounts[0],
      expiresAt: new Date(Date.now() + (grant.refreshLifetimeMs ?? TIGER_REFRESH_LIFETIME_MS)),
    },
    keyring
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

/** Stops any login in progress, deletes the saved credential and revokes it at Tiger. */
export async function disconnectTiger(
  userId: string,
  keyring: BrokerKeyring
): Promise<{ deleted: boolean; revoked: boolean }> {
  tigerLogins.cancel(userId);
  const clientId = tigerClientId();
  return deleteTigerCredential(userId, keyring, (refreshToken) =>
    clientId ? revokeTigerRefreshToken(clientId, refreshToken) : Promise.resolve(false)
  );
}
