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

/**
 * The only module that reads or writes the BrokerCredential table.
 * `brokerCredentials.test.ts` fails if any other source file names it.
 *
 * - Every query is keyed by the caller's user id. The one exception, {@link ibkrFlexUserIds},
 *   is for the daily job and returns user ids only.
 * - Status reads select status columns only, never the ciphertext or IV.
 * - The token is decrypted in one place: the argument of the connector call in
 *   {@link fetchStoredIbkrFlexSnapshot}. It is never returned, stored or logged.
 */

export const IBKR_FLEX = 'ibkr-flex';

export type Transaction = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** `ok`, or why the last fetch failed. Fixed codes only, never broker text. */
export type BrokerResult = 'ok' | 'account-changed' | 'unreadable' | 'error' | IbkrFlexFailure;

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

const rowKey = (userId: string) => ({ userId_connector: { userId, connector: IBKR_FLEX } });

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
  accountRef?: string
): Promise<boolean> {
  const { count } = await prisma.brokerCredential.updateMany({
    where: {
      userId,
      connector: IBKR_FLEX,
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
