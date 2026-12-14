import { logger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errorHandler.js';
import { findOrCreateBrokerCashPosition } from '../brokerCashPosition.js';
import { ownedBrokerCash } from '../ibkrConnectorOwnership.js';
import {
  ibkrRunMatchesSavedRows,
  ibkrRuns,
  reconcileIbkrInTransaction,
  restoreIbkr,
} from '../ibkrSyncService.js';
import { navTransaction } from '../unitTrustNavService.js';
import type { BrokerKeyring } from './credentialCrypto.js';
import {
  fetchStoredTigerSnapshot,
  tigerConnectionHeld,
  type BrokerResult,
  type TigerFetchDeps,
} from './credentialStore.js';
import { tigerJobQueue } from './flexJobQueue.js';
import type { BrokerSnapshot } from './snapshot.js';
import { refreshTigerGrant, revokeTigerRefreshToken, tigerClientId } from './tigerAuth.js';
import { tigerOAuthConnector } from './tigerOAuth.js';

/**
 * Sync Tiger (Phase 3 step 3): one Tiger read goes through the IBKR pipeline, for the
 * owner's rows stored at `Tiger` only. Preview, review, apply, checkpoint, verify, restore.
 *
 * The read runs on the Tiger job queue, never inside a request. Its snapshot stays in
 * server memory for a short time and never reaches the browser: the owner reviews the
 * changes, and the apply writes exactly the snapshot that was reviewed. A second Tiger
 * read could not do that, because every read has a new time and so a new preview state.
 * The state is in memory: a restart drops a waiting preview, and the owner syncs again.
 */

const TIGER = 'Tiger' as const;
/** A reviewed preview may be applied for this long after its Tiger read. */
export const TIGER_PREVIEW_TTL_MS = 10 * 60_000;
/** Held previews across all users. The oldest is dropped first. */
export const MAX_TIGER_PREVIEWS = 20;

const MESSAGES = {
  notConnected: 'Tiger is not connected, or the connection changed. Connect Tiger in Settings.',
  failed: 'The Tiger sync could not be prepared. Try again later.',
  replayed: 'This Tiger read was already saved. Sync again.',
  expired: 'This Tiger preview has expired. Sync again.',
  stale: 'This is not the latest Tiger preview. Sync again.',
  applying: 'This Tiger sync is already being saved. Wait a moment.',
  disconnected: 'Tiger was disconnected or connected again after this preview. Sync again.',
} as const;

type Preview = Awaited<ReturnType<typeof reconcileIbkrInTransaction>>;
type Review = Preview['review'];
type Cash = Extract<Preview, { state: string }>['cash'];

type Reading = { state: 'reading' };
type Ready = {
  state: 'ready';
  previewState: string;
  snapshot: BrokerSnapshot;
  cashPositionId: string;
  connectedAt: Date;
  accountRef: string;
  expiresAt: number;
  unchanged: boolean;
  review: Review;
  cash: Cash;
  applying: boolean;
};
/** `result` is a fixed connection result code. `message` is a fixed or reconcile refusal text. */
type Failed = { state: 'failed'; expiresAt: number; result?: BrokerResult; message?: string };
type Session = Reading | Ready | Failed;

const sessions = new Map<string, Session>();

/** What the owner sees. Never the snapshot, a token or a whole account id. */
export type TigerSyncStatus =
  | { state: 'idle' | 'reading' }
  | { state: 'failed'; result?: BrokerResult; message?: string }
  | {
      state: 'ready';
      previewState: string;
      asOf: string;
      expiresAt: string;
      unchanged: boolean;
      review: Review;
      cash: Cash;
    };

function sweep(now: number) {
  for (const [userId, session] of sessions)
    if (
      (session.state === 'failed' && session.expiresAt <= now) ||
      (session.state === 'ready' && session.expiresAt <= now && !session.applying)
    )
      sessions.delete(userId);
}

export function tigerSyncStatus(userId: string, now = Date.now()): TigerSyncStatus {
  sweep(now);
  const session = sessions.get(userId);
  if (!session) return { state: 'idle' };
  if (session.state === 'reading') return { state: 'reading' };
  if (session.state === 'failed') {
    const { result, message } = session;
    return { state: 'failed', ...(result && { result }), ...(message && { message }) };
  }
  return {
    state: 'ready',
    previewState: session.previewState,
    asOf: session.snapshot.asOf,
    expiresAt: new Date(session.expiresAt).toISOString(),
    unchanged: session.unchanged,
    review: session.review,
    cash: session.cash,
  };
}

/** Drops a waiting read or a held preview: on cancel, disconnect, and when a login starts. */
export function clearTigerSync(userId: string): void {
  sessions.delete(userId);
}

/** For tests. */
export const resetTigerSync = () => sessions.clear();

function defaultDeps(): TigerFetchDeps | null {
  const clientId = tigerClientId();
  if (!clientId) return null;
  return {
    refresh: (refreshToken) => refreshTigerGrant(clientId, refreshToken),
    revoke: (refreshToken) => revokeTigerRefreshToken(clientId, refreshToken),
    connector: tigerOAuthConnector,
  };
}

/** Keeps the newest previews when more than the limit are held. */
function hold(userId: string, session: Ready) {
  sessions.delete(userId);
  sessions.set(userId, session);
  const held = [...sessions].filter(([, s]) => s.state === 'ready' && !s.applying);
  for (const [id] of held.slice(0, Math.max(0, held.length - MAX_TIGER_PREVIEWS)))
    sessions.delete(id);
}

/** One Tiger read and its preview. Runs on the Tiger job queue. Writes nothing. */
async function readAndPreview(
  userId: string,
  keyring: BrokerKeyring,
  reading: Reading,
  deps: TigerFetchDeps | null,
  now: () => number
): Promise<void> {
  // A cancel, a disconnect or a new login replaced this read: its result is dropped.
  const current = () => sessions.get(userId) === reading;
  const fail = (failure: Omit<Failed, 'state' | 'expiresAt'>) => {
    if (current())
      sessions.set(userId, {
        state: 'failed',
        expiresAt: now() + TIGER_PREVIEW_TTL_MS,
        ...failure,
      });
  };
  try {
    if (!deps) return fail({ message: MESSAGES.failed });
    const fetched = await fetchStoredTigerSnapshot(userId, keyring, deps);
    if (!fetched) return fail({ message: MESSAGES.notConnected });
    if (fetched.result !== 'ok' || !('snapshot' in fetched))
      return fail({ result: fetched.result });
    const { snapshot, connectedAt } = fetched;
    const { accountRef } = snapshot;
    // The store already refused a snapshot without the saved account. Fail closed anyway.
    if (snapshot.storageLocation !== TIGER || !accountRef) return fail({ result: 'rejected' });
    const { cashPositionId, preview } = await navTransaction(async (tx) => {
      const cash = await ownedBrokerCash(tx, userId, TIGER);
      return {
        cashPositionId: cash.id,
        preview: await reconcileIbkrInTransaction(tx, userId, {
          kind: 'sync',
          cashPositionId: cash.id,
          snapshot,
          storageLocation: TIGER,
        }),
      };
    });
    if (preview.applied || !('state' in preview) || !preview.state)
      return fail({ message: MESSAGES.replayed });
    if (!current()) return;
    hold(userId, {
      state: 'ready',
      previewState: preview.state,
      snapshot,
      cashPositionId,
      connectedAt,
      accountRef,
      expiresAt: now() + TIGER_PREVIEW_TTL_MS,
      unchanged: preview.unchanged,
      review: preview.review,
      cash: preview.cash,
      applying: false,
    });
  } catch (error) {
    // A reconcile refusal is fixed text plus the owner's own ticker. Anything else is not shown.
    if (error instanceof AppError && error.statusCode < 500)
      return fail({ message: error.message });
    logger.error('Tiger sync preview failed', {
      name: error instanceof Error ? error.name : typeof error,
    });
    fail({ message: MESSAGES.failed });
  }
}

export type TigerPreviewStart = 'queued' | 'reading' | 'busy' | 'full';

/**
 * Queues one Tiger read and preview. `reading`: this user's read is already waiting or
 * running. `busy`: a connection check holds the user's place in the queue.
 */
export function startTigerSyncPreview(
  userId: string,
  keyring: BrokerKeyring,
  deps: TigerFetchDeps | null = defaultDeps(),
  now: () => number = Date.now
): TigerPreviewStart {
  sweep(now());
  const session = sessions.get(userId);
  if (session?.state === 'reading') return 'reading';
  if (session?.state === 'ready' && session.applying) return 'busy';
  if (tigerJobQueue.has(userId)) return 'busy';
  const reading: Reading = { state: 'reading' };
  const outcome = tigerJobQueue.enqueue(userId, () =>
    readAndPreview(userId, keyring, reading, deps, now)
  );
  if (outcome === 'full') return 'full';
  if (outcome === 'already-queued') return 'busy';
  sessions.set(userId, reading);
  return 'queued';
}

/** True while this user's Tiger read for a sync is waiting or running. */
export function tigerSyncReading(userId: string): boolean {
  return sessions.get(userId)?.state === 'reading';
}

/**
 * Saves the reviewed preview. `previewState` is the state the owner reviewed. The write
 * runs only while the Tiger connection the snapshot came from is still in place, and only
 * when the saved rows still equal the ones the preview read. Then a second read checks
 * that the saved rows equal the new checkpoint.
 */
export async function applyTigerSync(userId: string, previewState: string, now = Date.now()) {
  const session = sessions.get(userId);
  if (!session || session.state !== 'ready') throw new AppError(MESSAGES.expired, 409);
  if (session.applying) throw new AppError(MESSAGES.applying, 409);
  if (session.expiresAt <= now) {
    sessions.delete(userId);
    throw new AppError(MESSAGES.expired, 409);
  }
  if (session.previewState !== previewState) throw new AppError(MESSAGES.stale, 409);
  session.applying = true;
  try {
    const result = await navTransaction(async (tx) => {
      const held = await tigerConnectionHeld(tx, userId, session.connectedAt, session.accountRef);
      if (!held) throw new AppError(MESSAGES.disconnected, 409);
      return reconcileIbkrInTransaction(tx, userId, {
        kind: 'sync',
        cashPositionId: session.cashPositionId,
        snapshot: session.snapshot,
        storageLocation: TIGER,
        expectedState: previewState,
      });
    });
    if (!result.applied || !('runId' in result) || !result.runId)
      throw new AppError(MESSAGES.failed, 500);
    const verified = await ibkrRunMatchesSavedRows(userId, result.runId, TIGER);
    return {
      applied: true as const,
      verified,
      runId: result.runId,
      unchanged: result.unchanged,
      review: session.review,
      cash: session.cash,
    };
  } finally {
    // Saved or refused, this preview is spent: a refusal means the records or the
    // connection changed, so the owner reads Tiger again.
    if (sessions.get(userId) === session) sessions.delete(userId);
  }
}

/** The owner's single USD cash record at Tiger, created at zero when missing. */
export async function tigerCashPosition(userId: string): Promise<{ id: string }> {
  const position = await navTransaction((tx) => findOrCreateBrokerCashPosition(tx, userId, TIGER));
  return { id: position.id };
}

export function tigerSyncRuns(userId: string) {
  return ibkrRuns(userId, TIGER);
}

/** Restores a Tiger checkpoint held on the server. Answers the review only. */
export async function restoreTigerSync(userId: string, runId: string, apply: boolean) {
  const { applied, review } = await restoreIbkr(userId, runId, apply, TIGER);
  return { applied, runId, review };
}
