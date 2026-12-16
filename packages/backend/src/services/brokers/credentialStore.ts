import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errorHandler.js';
import {
  BrokerSecretUnreadableError,
  openBrokerSecret,
  sealBrokerSecret,
  type BrokerKeyring,
} from './credentialCrypto.js';
import {
  IbkrFlexError,
  ibkrFlexConnector,
  type IbkrFlexCredential,
  type IbkrFlexFailure,
} from './ibkrFlex.js';
import type { BrokerConnector, BrokerSnapshot } from './snapshot.js';
import type { TigerGrant } from './tigerAuth.js';
import {
  TigerOAuthError,
  type TigerOAuthCredential,
  type TigerOAuthFailure,
} from './tigerOAuth.js';

/**
 * The only module that reads or writes the BrokerCredential table.
 * `brokerCredentials.test.ts` fails if any other source file names it.
 *
 * - Every query is keyed by the caller's user id. The one exception, {@link ibkrFlexUserIds},
 *   is for the daily job and returns user ids only.
 * - Status reads select status columns only, never the ciphertext or IV.
 * - The Flex token is decrypted in one place: the argument of the connector call in
 *   {@link fetchStoredIbkrFlexSnapshot}. It is never returned, stored or logged.
 * - The Tiger secret is decrypted in {@link openTigerSecret} only, for one refresh and
 *   connector call or for one revocation. It is never returned, stored or logged.
 */

export const IBKR_FLEX = 'ibkr-flex';
export const TIGER_OAUTH = 'tiger-oauth';
type Connector = typeof IBKR_FLEX | typeof TIGER_OAUTH;

export type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** `ok`, or why the last fetch failed. Fixed codes only, never broker text. */
export type BrokerResult =
  | 'ok'
  | 'account-changed'
  | 'unreadable'
  | 'error'
  | IbkrFlexFailure
  | TigerOAuthFailure;

export interface IbkrFlexCredentialInput {
  token: string;
  queryId: string;
  /** Midnight UTC on the expiry date the user read in IBKR. */
  expiresAt: Date;
}

export interface IbkrFlexStatus {
  connector: typeof IBKR_FLEX;
  tokenLast4: string;
  accountIdLast4: string | null;
  /** `YYYY-MM-DD`. */
  expiresOn: string | null;
  lastResult: string | null;
  lastResultAt: string | null;
}

// Never add `ciphertext` or `iv` here: these fields go to the browser.
const STATUS_FIELDS = {
  tokenLast4: true,
  accountIdLast4: true,
  expiresAt: true,
  lastResult: true,
  lastResultAt: true,
} as const;

type StatusRow = {
  tokenLast4: string;
  accountIdLast4: string | null;
  expiresAt: Date | null;
  lastResult: string | null;
  lastResultAt: Date | null;
};

const rowKey = (userId: string, connector: Connector = IBKR_FLEX) => ({
  userId_connector: { userId, connector },
});

function statusOf(row: StatusRow): IbkrFlexStatus {
  return {
    connector: IBKR_FLEX,
    tokenLast4: row.tokenLast4,
    accountIdLast4: row.accountIdLast4,
    expiresOn: row.expiresAt?.toISOString().slice(0, 10) ?? null,
    lastResult: row.lastResult,
    lastResultAt: row.lastResultAt?.toISOString() ?? null,
  };
}

/**
 * Encrypts and saves the user's Flex token and query ID, replacing any earlier token.
 * A replacement keeps the stored account, so a new token must still read the same account.
 * To connect another account, the user disconnects first.
 */
export async function saveIbkrFlexCredential(
  userId: string,
  input: IbkrFlexCredentialInput,
  keyring: BrokerKeyring
): Promise<IbkrFlexStatus> {
  const sealed = sealBrokerSecret(keyring, { userId, connector: IBKR_FLEX }, input.token);
  const fields = {
    ciphertext: Buffer.from(sealed.ciphertext),
    iv: Buffer.from(sealed.iv),
    keyVersion: sealed.keyVersion,
    queryId: input.queryId,
    expiresAt: input.expiresAt,
    tokenLast4: input.token.slice(-4),
    lastResult: null,
    lastResultAt: null,
  };
  const row = await prisma.brokerCredential.upsert({
    where: rowKey(userId),
    create: { userId, connector: IBKR_FLEX, ...fields },
    update: fields,
    select: STATUS_FIELDS,
  });
  return statusOf(row);
}

export async function ibkrFlexCredentialStatus(userId: string): Promise<IbkrFlexStatus | null> {
  const row = await prisma.brokerCredential.findUnique({
    where: rowKey(userId),
    select: STATUS_FIELDS,
  });
  return row ? statusOf(row) : null;
}

/** Users with a saved Flex credential, for the daily comparison job. Ids only. */
export async function ibkrFlexUserIds(): Promise<string[]> {
  const rows = await prisma.brokerCredential.findMany({
    where: { connector: IBKR_FLEX },
    select: { userId: true },
  });
  return rows.map((row) => row.userId);
}

/** Deletes the user's Flex credential. Returns false when there was none. */
export async function deleteIbkrFlexCredential(userId: string): Promise<boolean> {
  const { count } = await prisma.brokerCredential.deleteMany({
    where: { userId, connector: IBKR_FLEX },
  });
  return count > 0;
}

function resultOf(error: unknown): BrokerResult {
  if (error instanceof BrokerSecretUnreadableError) return 'unreadable';
  if (error instanceof IbkrFlexError) return error.reason;
  if (error instanceof TigerOAuthError) return error.reason;
  // Fixed-text refusals of the report itself, such as a wrong query shape or venue.
  if (error instanceof AppError && error.statusCode < 500) return 'unsupported';
  return 'error';
}

/**
 * Records a fetch result on the row it was fetched with. The IV changes on every save, so
 * a token saved again or disconnected during the fetch wins, and this result is dropped.
 * `accountRef` is stored only while the row has no account yet or already has this one.
 */
async function recordResult(
  userId: string,
  iv: Uint8Array,
  result: BrokerResult,
  accountRef?: string,
  connector: Connector = IBKR_FLEX
): Promise<boolean> {
  const { count } = await prisma.brokerCredential.updateMany({
    where: {
      userId,
      connector,
      iv: Buffer.from(iv),
      ...(accountRef ? { OR: [{ accountIdLast4: null }, { accountIdLast4: accountRef }] } : {}),
    },
    data: {
      lastResult: result,
      lastResultAt: new Date(),
      ...(accountRef ? { accountIdLast4: accountRef } : {}),
    },
  });
  return count > 0;
}

/** `connectedAt` names the connection the snapshot came from: a reconnect makes a new one. */
export type StoredFetch =
  | { result: 'ok'; snapshot: BrokerSnapshot; connectedAt: Date }
  | { result: BrokerResult };

/**
 * Fetches one Flex report with the user's saved credential and records the result.
 * Returns null when there is nothing to record: no credential, or it changed meanwhile.
 * A report from another account than the stored one is refused (`account-changed`).
 * Call it only through the Flex job queue: one fetch at a time, never in an HTTP request.
 */
export async function fetchStoredIbkrFlexSnapshot(
  userId: string,
  keyring: BrokerKeyring,
  connector: BrokerConnector<IbkrFlexCredential> = ibkrFlexConnector
): Promise<StoredFetch | null> {
  const row = await prisma.brokerCredential.findUnique({
    where: rowKey(userId),
    select: {
      ciphertext: true,
      iv: true,
      keyVersion: true,
      queryId: true,
      accountIdLast4: true,
      createdAt: true,
    },
  });
  if (!row) return null;
  let snapshot: BrokerSnapshot;
  try {
    // The only decryption: the plaintext lives in this argument for one connector call.
    snapshot = await connector.fetchSnapshot({
      token: openBrokerSecret(keyring, { userId, connector: IBKR_FLEX }, row),
      queryId: row.queryId ?? '',
    });
  } catch (error) {
    const result = resultOf(error);
    // Fixed codes only. The error object could carry a request or a reply.
    if (result === 'error')
      logger.error('IBKR Flex fetch failed unexpectedly', {
        name: error instanceof Error ? error.name : typeof error,
      });
    else logger.warn('IBKR Flex fetch failed', { result });
    return (await recordResult(userId, row.iv, result)) ? { result } : null;
  }
  const { accountRef } = snapshot;
  if (!accountRef || (row.accountIdLast4 ?? accountRef) !== accountRef) {
    // Fail closed: a report that names no account, or another account, is never used.
    const result: BrokerResult = accountRef ? 'account-changed' : 'rejected';
    logger.warn('IBKR Flex report refused: not from the saved account', { result });
    return (await recordResult(userId, row.iv, result)) ? { result } : null;
  }
  if (!(await recordResult(userId, row.iv, 'ok', accountRef))) return null;
  return { result: 'ok', snapshot, connectedAt: row.createdAt };
}

/**
 * Runs `write` in a transaction while the Flex connection from `connectedAt` stays in place.
 * The row lock makes a disconnect wait until `write` commits, and the disconnect then
 * deletes what it wrote. A connection already deleted, or replaced by a new one, makes this
 * return false without running `write`. A saved replacement token keeps the connection.
 */
export async function whileIbkrFlexConnected(
  userId: string,
  connectedAt: Date,
  write: (tx: Transaction) => Promise<void>
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ createdAt: Date }[]>`
      SELECT "createdAt" FROM "BrokerCredential"
      WHERE "userId" = ${userId} AND "connector" = ${IBKR_FLEX}
      FOR KEY SHARE`;
    if (rows[0]?.createdAt.getTime() !== connectedAt.getTime()) return false;
    await write(tx);
    return true;
  });
}

// ---- Tiger OAuth2 ----------------------------------------------------------------------

/**
 * What a Tiger row seals: the refresh token and the account it reads. The gateway needs the
 * whole account id, so it is encrypted with the token and never stored in plain text.
 */
const tigerSecretSchema = z.object({
  v: z.literal(1),
  refreshToken: z.string().min(1),
  account: z.string().regex(/^[A-Za-z0-9]{4,32}$/),
});
type TigerSecret = z.infer<typeof tigerSecretSchema>;

export interface TigerCredentialInput {
  refreshToken: string;
  /** The whole Tiger account id. */
  account: string;
  /** When the refresh token stops working, as far as FolioBuddy knows. */
  expiresAt: Date;
}

export interface TigerStatus {
  connector: typeof TIGER_OAUTH;
  accountIdLast4: string | null;
  /** `YYYY-MM-DD`: reconnect Tiger before this date. */
  expiresOn: string | null;
  lastResult: string | null;
  lastResultAt: string | null;
}

/**
 * True while the Tiger connection a snapshot was read from is still in place: the same row
 * (`connectedAt`) for the same account. Call it inside the transaction that writes the
 * snapshot. The row lock makes a disconnect wait until that transaction ends, so a
 * disconnect cannot land between this check and the write. A connection already deleted,
 * or deleted and made again, answers false. The lock does not stop a token refresh or a
 * reconnect, which update the row and keep it. Neither can change the account, and the
 * caller drops its held snapshot when a login starts.
 */
export async function tigerConnectionHeld(
  tx: Pick<Transaction, '$queryRaw'>,
  userId: string,
  connectedAt: Date,
  accountRef: string
): Promise<boolean> {
  return connectionHeld(tx, TIGER_OAUTH, userId, connectedAt, accountRef);
}

/**
 * The same check for the IBKR Flex connection a report was read from. Disconnecting Flex
 * deletes the row, so a disconnect waits for the write or makes it refuse.
 */
export async function ibkrFlexConnectionHeld(
  tx: Pick<Transaction, '$queryRaw'>,
  userId: string,
  connectedAt: Date,
  accountRef: string
): Promise<boolean> {
  return connectionHeld(tx, IBKR_FLEX, userId, connectedAt, accountRef);
}

async function connectionHeld(
  tx: Pick<Transaction, '$queryRaw'>,
  connector: Connector,
  userId: string,
  connectedAt: Date,
  accountRef: string
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ createdAt: Date; accountIdLast4: string | null }[]>`
    SELECT "createdAt", "accountIdLast4" FROM "BrokerCredential"
    WHERE "userId" = ${userId} AND "connector" = ${connector}
    FOR KEY SHARE`;
  return (
    rows.length === 1 &&
    rows[0].createdAt.getTime() === connectedAt.getTime() &&
    rows[0].accountIdLast4 === accountRef
  );
}

/** The ids of users with a saved Tiger connection. Ids only: no row content. */
export async function tigerUserIds(): Promise<string[]> {
  const rows = await prisma.brokerCredential.findMany({
    where: { connector: TIGER_OAUTH },
    select: { userId: true },
  });
  return rows.map((row) => row.userId);
}

function tigerStatusOf(row: StatusRow): TigerStatus {
  return {
    connector: TIGER_OAUTH,
    accountIdLast4: row.accountIdLast4,
    expiresOn: row.expiresAt?.toISOString().slice(0, 10) ?? null,
    lastResult: row.lastResult,
    lastResultAt: row.lastResultAt?.toISOString() ?? null,
  };
}

function sealTigerSecret(userId: string, keyring: BrokerKeyring, secret: TigerSecret) {
  const sealed = sealBrokerSecret(
    keyring,
    { userId, connector: TIGER_OAUTH },
    JSON.stringify(secret)
  );
  return {
    ciphertext: Buffer.from(sealed.ciphertext),
    iv: Buffer.from(sealed.iv),
    keyVersion: sealed.keyVersion,
  };
}

/** The only Tiger decryption. A value that opens but has another shape is unreadable too. */
function openTigerSecret(
  userId: string,
  keyring: BrokerKeyring,
  row: { ciphertext: Uint8Array; iv: Uint8Array; keyVersion: number }
): TigerSecret {
  const plaintext = openBrokerSecret(keyring, { userId, connector: TIGER_OAUTH }, row);
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    throw new BrokerSecretUnreadableError();
  }
  const parsed = tigerSecretSchema.safeParse(raw);
  if (!parsed.success) throw new BrokerSecretUnreadableError();
  return parsed.data;
}

const isDuplicateRow = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/** Rows that change under a write are read again this many times before the write gives up. */
const MAX_WRITE_ATTEMPTS = 3;
const SECRET_FIELDS = { ciphertext: true, iv: true, keyVersion: true } as const;

/** Revokes the refresh token a replaced or deleted row held. Never throws. */
async function revokeSealed(
  userId: string,
  keyring: BrokerKeyring,
  row: { ciphertext: Uint8Array; iv: Uint8Array; keyVersion: number },
  revoke: (refreshToken: string) => Promise<boolean>,
  keep?: string
): Promise<boolean> {
  try {
    const { refreshToken } = openTigerSecret(userId, keyring, row);
    if (refreshToken === keep) return true;
    return await revoke(refreshToken);
  } catch {
    // No cause: the error could come from a call that held the token.
    return false;
  }
}

/**
 * Encrypts and saves a Tiger login. A reconnect replaces the refresh token and must read
 * the same account: a login for another account changes nothing and answers
 * `account-changed`. To connect another account, the user disconnects first.
 * The refresh token a reconnect replaces is revoked at Tiger (best effort).
 */
export async function saveTigerCredential(
  userId: string,
  input: TigerCredentialInput,
  keyring: BrokerKeyring,
  revoke?: (refreshToken: string) => Promise<boolean>
): Promise<TigerStatus | 'account-changed'> {
  const accountIdLast4 = input.account.slice(-4);
  const fields = {
    ...sealTigerSecret(userId, keyring, {
      v: 1,
      refreshToken: input.refreshToken,
      account: input.account,
    }),
    expiresAt: input.expiresAt,
    lastResult: null,
    lastResultAt: null,
  };
  const saved: TigerStatus = {
    connector: TIGER_OAUTH,
    accountIdLast4,
    expiresOn: input.expiresAt.toISOString().slice(0, 10),
    lastResult: null,
    lastResultAt: null,
  };
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const old = await prisma.brokerCredential.findUnique({
      where: rowKey(userId, TIGER_OAUTH),
      select: { ...SECRET_FIELDS, accountIdLast4: true },
    });
    if (!old) {
      try {
        await prisma.brokerCredential.create({
          // Tiger shows no part of a token: the owner never sees or types one.
          data: { userId, connector: TIGER_OAUTH, tokenLast4: '', accountIdLast4, ...fields },
          select: { userId: true },
        });
        return saved;
      } catch (error) {
        // A row appeared meanwhile. Read it and decide again.
        if (isDuplicateRow(error)) continue;
        throw error;
      }
    }
    if (old.accountIdLast4 !== accountIdLast4) return 'account-changed';
    // Two accounts can end in the same 4 characters, so compare the whole sealed account.
    // A row that no longer opens has no account to compare: the reconnect repairs it.
    let oldAccount: string | null = null;
    try {
      oldAccount = openTigerSecret(userId, keyring, old).account;
    } catch {
      // No cause: the error could come from a call that held the token.
    }
    if (oldAccount !== null && oldAccount !== input.account) return 'account-changed';
    // Compare-and-set on the row that was read, so the token revoked below is the token
    // this write replaced.
    const { count } = await prisma.brokerCredential.updateMany({
      where: { userId, connector: TIGER_OAUTH, accountIdLast4, iv: Buffer.from(old.iv) },
      data: fields,
    });
    if (count === 0) continue;
    if (revoke) await revokeSealed(userId, keyring, old, revoke, input.refreshToken);
    return saved;
  }
  // The row kept changing under this write. The caller revokes the unsaved login.
  throw new AppError('The Tiger connection could not be saved.', 503);
}

export async function tigerCredentialStatus(userId: string): Promise<TigerStatus | null> {
  const row = await prisma.brokerCredential.findUnique({
    where: rowKey(userId, TIGER_OAUTH),
    select: STATUS_FIELDS,
  });
  return row ? tigerStatusOf(row) : null;
}

/**
 * Deletes the user's Tiger credential, then asks Tiger to revoke its refresh token.
 * `revoked` is false when Tiger did not confirm it, or the saved value could not be read.
 * The row is deleted first, so a slow or failing revocation never keeps it. The delete
 * names the IV that was read: a check can replace the refresh token at any time, and the
 * token revoked here must be the token that was deleted.
 */
export async function deleteTigerCredential(
  userId: string,
  keyring: BrokerKeyring,
  revoke: (refreshToken: string) => Promise<boolean>
): Promise<{ deleted: boolean; revoked: boolean }> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row = await prisma.brokerCredential.findUnique({
      where: rowKey(userId, TIGER_OAUTH),
      select: SECRET_FIELDS,
    });
    if (!row) return { deleted: false, revoked: false };
    const { count } = await prisma.brokerCredential.deleteMany({
      where: { userId, connector: TIGER_OAUTH, iv: Buffer.from(row.iv) },
    });
    if (count > 0)
      return { deleted: true, revoked: await revokeSealed(userId, keyring, row, revoke) };
  }
  // The row kept changing. Delete whatever is there: its token cannot be named for Tiger.
  await prisma.brokerCredential.deleteMany({ where: { userId, connector: TIGER_OAUTH } });
  return { deleted: true, revoked: false };
}

/**
 * Saves the refresh token Tiger issued in place of the one just used. Written with
 * `WHERE iv = <the IV that was read>`, so a reconnect or a disconnect during the refresh
 * wins. Returns the new IV, or null when the row changed meanwhile.
 */
async function rotateTigerSecret(
  userId: string,
  keyring: BrokerKeyring,
  iv: Uint8Array,
  secret: TigerSecret,
  expiresAt?: Date
): Promise<Uint8Array | null> {
  const sealed = sealTigerSecret(userId, keyring, secret);
  const { count } = await prisma.brokerCredential.updateMany({
    where: { userId, connector: TIGER_OAUTH, iv: Buffer.from(iv) },
    data: { ...sealed, ...(expiresAt ? { expiresAt } : {}) },
  });
  return count > 0 ? sealed.iv : null;
}

export interface TigerFetchDeps {
  /** Exchanges the saved refresh token for a 1-hour access token. */
  refresh(refreshToken: string): Promise<TigerGrant>;
  /** Revokes a refresh token that could not be saved. */
  revoke(refreshToken: string): Promise<boolean>;
  connector: BrokerConnector<TigerOAuthCredential>;
  now?: () => number;
}

/**
 * Refreshes the user's Tiger access, reads one snapshot and records the result.
 * Returns null when there is nothing to record: no credential, or it changed meanwhile.
 * A snapshot from another account than the saved one is refused (`account-changed`).
 * Call it only through the Tiger job queue: one fetch per user at a time, because Tiger
 * may replace the refresh token on every use, and never in an HTTP request.
 */
export async function fetchStoredTigerSnapshot(
  userId: string,
  keyring: BrokerKeyring,
  deps: TigerFetchDeps
): Promise<StoredFetch | null> {
  const row = await prisma.brokerCredential.findUnique({
    where: rowKey(userId, TIGER_OAUTH),
    select: {
      ciphertext: true,
      iv: true,
      keyVersion: true,
      accountIdLast4: true,
      createdAt: true,
    },
  });
  if (!row) return null;
  let iv: Uint8Array = row.iv;
  const record = (result: BrokerResult, accountRef?: string) =>
    recordResult(userId, iv, result, accountRef, TIGER_OAUTH);
  let snapshot: BrokerSnapshot;
  try {
    const secret = openTigerSecret(userId, keyring, row);
    const grant = await deps.refresh(secret.refreshToken);
    const lifetime = grant.refreshLifetimeMs;
    const expiresAt =
      lifetime === undefined ? undefined : new Date((deps.now ?? Date.now)() + lifetime);
    if (grant.refreshToken === secret.refreshToken) {
      // Tiger kept the refresh token. A lifetime it states still moves the reconnect-by date.
      if (expiresAt)
        await prisma.brokerCredential.updateMany({
          where: { userId, connector: TIGER_OAUTH, iv: Buffer.from(iv) },
          data: { expiresAt },
        });
    } else {
      // Tiger replaced the refresh token. Save the new one before anything else.
      const next = await rotateTigerSecret(
        userId,
        keyring,
        iv,
        { ...secret, refreshToken: grant.refreshToken },
        expiresAt
      ).catch(async (error: unknown) => {
        // The new token could not be saved, and Tiger may have ended the old one. Revoke
        // the new one, so no live token exists that no row holds.
        await deps.revoke(grant.refreshToken).catch(() => false);
        throw error;
      });
      if (!next) {
        // Reconnected or disconnected meanwhile: nothing holds this token, so revoke it.
        await deps.revoke(grant.refreshToken).catch(() => false);
        return null;
      }
      iv = next;
    }
    snapshot = await deps.connector.fetchSnapshot({
      accessToken: grant.accessToken,
      account: secret.account,
    });
  } catch (error) {
    const result = resultOf(error);
    // Fixed codes only. The error object could carry a request or a reply.
    if (result === 'error')
      logger.error('Tiger fetch failed unexpectedly', {
        name: error instanceof Error ? error.name : typeof error,
      });
    else logger.warn('Tiger fetch failed', { result });
    return (await record(result)) ? { result } : null;
  }
  const { accountRef } = snapshot;
  if (!accountRef || row.accountIdLast4 !== accountRef) {
    // Fail closed: a snapshot that names no account, or another account, is never used.
    const result: BrokerResult = accountRef ? 'account-changed' : 'rejected';
    logger.warn('Tiger snapshot refused: not from the saved account', { result });
    return (await record(result)) ? { result } : null;
  }
  if (!(await record('ok', accountRef))) return null;
  return { result: 'ok', snapshot, connectedAt: row.createdAt };
}
