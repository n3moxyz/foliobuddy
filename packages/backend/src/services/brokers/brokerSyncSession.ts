import { logger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errorHandler.js';
import { ownedBrokerCash } from '../ibkrConnectorOwnership.js';
import {
  ibkrRunMatchesSavedRows,
  reconcileIbkrInTransaction,
  type SyncLocation,
} from '../ibkrSyncService.js';
import { navTransaction } from '../unitTrustNavService.js';
import type { BrokerResult, StoredFetch, Transaction } from './credentialStore.js';
import type { FlexJobQueue } from './flexJobQueue.js';
import type { BrokerSnapshot } from './snapshot.js';

/**
 * One broker read through the IBKR pipeline, for the owner's rows at one storage location:
 * preview, review, apply, checkpoint, verify. Sync Tiger (tigerSync.ts), the IBKR Flex
 * review (ibkrFlexSync.ts) and the automatic daily sync (brokerAutoSync.ts) all use these
 * steps. None of them computes a change itself: reconcileIbkrInTransaction does.
 *
 * A review session holds one read and its preview in server memory for a short time. The
 * snapshot never reaches the browser: the owner reviews the changes, and the apply writes
 * exactly the snapshot that was reviewed. A restart drops a waiting preview.
 */

/** A reviewed preview may be applied for this long after its read. */
export const SYNC_PREVIEW_TTL_MS = 10 * 60_000;
/** Held previews across all users, per broker. The oldest is dropped first. */
export const MAX_SYNC_PREVIEWS = 20;

export type Preview = Awaited<ReturnType<typeof reconcileIbkrInTransaction>>;
export type Review = Preview['review'];
export type Cash = Extract<Preview, { state: string }>['cash'];
export type HeldPreview = Extract<Preview, { state: string }>;

/** The connection a read came from was disconnected or replaced before its apply. */
export class BrokerDisconnectedError extends AppError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'BrokerDisconnectedError';
  }
}

/** Checks, inside the write's transaction, that the read's connection is still saved. */
export type ConnectionHeld = (
  tx: Pick<Transaction, '$queryRaw'>,
  userId: string,
  connectedAt: Date,
  accountRef: string
) => Promise<boolean>;

/** The preview of one snapshot. Writes nothing. A replayed read has no preview state. */
export async function previewBrokerSnapshot(
  userId: string,
  location: SyncLocation,
  snapshot: BrokerSnapshot
): Promise<{ cashPositionId: string; preview: Preview }> {
  return navTransaction(async (tx) => {
    const cash = await ownedBrokerCash(tx, userId, location);
    return {
      cashPositionId: cash.id,
      preview: await reconcileIbkrInTransaction(tx, userId, {
        kind: 'sync',
        cashPositionId: cash.id,
        snapshot,
        storageLocation: location,
      }),
    };
  });
}

export interface ApplyInput {
  location: SyncLocation;
  snapshot: BrokerSnapshot;
  cashPositionId: string;
  previewState: string;
  connectedAt: Date;
  accountRef: string;
  held: ConnectionHeld;
  /** Fixed text for a connection that changed after the read. */
  disconnected: string;
  /**
   * More checks inside the write's transaction, after the connection check and before the
   * write. A throw saves nothing. The automatic sync checks owner edits and custody here.
   */
  guard?: (tx: SyncTx) => Promise<void>;
}

export type SyncTx = Parameters<Parameters<typeof navTransaction>[0]>[0];

/** The save committed, but the second read failed. The run exists, so report it unverified. */
async function verifySaved(userId: string, runId: string, location: SyncLocation) {
  try {
    return await ibkrRunMatchesSavedRows(userId, runId, location);
  } catch (error) {
    logger.error('Broker sync verification read failed', {
      location,
      name: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/**
 * Saves exactly the previewed snapshot, while the connection it came from is still saved
 * and the rows still equal the ones the preview read. A second read then checks that the
 * saved rows equal the new checkpoint.
 */
export async function applyBrokerSnapshot(userId: string, input: ApplyInput, failed: string) {
  const result = await navTransaction(async (tx) => {
    if (!(await input.held(tx, userId, input.connectedAt, input.accountRef)))
      throw new BrokerDisconnectedError(input.disconnected);
    await input.guard?.(tx);
    return reconcileIbkrInTransaction(tx, userId, {
      kind: 'sync',
      cashPositionId: input.cashPositionId,
      snapshot: input.snapshot,
      storageLocation: input.location,
      expectedState: input.previewState,
    });
  });
  if (!result.applied || !('runId' in result) || !result.runId) throw new AppError(failed, 500);
  const verified = await verifySaved(userId, result.runId, input.location);
  return { runId: result.runId, unchanged: result.unchanged, verified };
}

export interface SessionMessages {
  notConnected: string;
  failed: string;
  replayed: string;
  expired: string;
  stale: string;
  applying: string;
  disconnected: string;
}

export interface SessionConfig {
  location: SyncLocation;
  queue: FlexJobQueue;
  messages: SessionMessages;
  held: ConnectionHeld;
  /** Runs once a read succeeded, before its preview. Its failure never stops the preview. */
  afterRead?: (
    userId: string,
    fetched: Extract<StoredFetch, { snapshot: BrokerSnapshot }>
  ) => Promise<void>;
}

/** Reads the stored connection. null: this server cannot read this broker. */
export type ReadSnapshot = (() => Promise<StoredFetch | null>) | null;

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
  /** When this read started. A saved review covers automatic runs that started before it. */
  readAt: number;
};
/** `result` is a fixed connection result code. `message` is a fixed or reconcile refusal text. */
type Failed = { state: 'failed'; expiresAt: number; result?: BrokerResult; message?: string };
type Session = Reading | Ready | Failed;

/** What the owner sees. Never the snapshot, a token or a whole account id. */
export type SyncSessionStatus =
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

export type PreviewStart = 'queued' | 'reading' | 'busy' | 'full';

function statusOf(session: Session | undefined): SyncSessionStatus {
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

/** The review sessions of one broker. Each user holds at most one read or preview. */
export function createSyncSessions(config: SessionConfig) {
  const { location, queue, messages } = config;
  const sessions = new Map<string, Session>();

  const sweep = (now: number) => {
    for (const [userId, session] of sessions)
      if (
        (session.state === 'failed' && session.expiresAt <= now) ||
        (session.state === 'ready' && session.expiresAt <= now && !session.applying)
      )
        sessions.delete(userId);
  };

  /** Keeps the newest previews when more than the limit are held. */
  const hold = (userId: string, session: Ready) => {
    sessions.delete(userId);
    sessions.set(userId, session);
    const held = [...sessions].filter(([, s]) => s.state === 'ready' && !s.applying);
    for (const [id] of held.slice(0, Math.max(0, held.length - MAX_SYNC_PREVIEWS)))
      sessions.delete(id);
  };

  async function afterRead(
    userId: string,
    fetched: Extract<StoredFetch, { snapshot: BrokerSnapshot }>
  ) {
    try {
      await config.afterRead?.(userId, fetched);
    } catch (error) {
      logger.error('Broker sync after-read step failed', {
        location,
        name: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  /** One read and its preview. Runs on the broker's job queue. Writes no position. */
  async function readAndPreview(
    userId: string,
    reading: Reading,
    read: ReadSnapshot,
    now: () => number
  ) {
    // A cancel, a disconnect or a new login replaced this read: its result is dropped.
    const current = () => sessions.get(userId) === reading;
    const fail = (failure: Omit<Failed, 'state' | 'expiresAt'>) => {
      if (current())
        sessions.set(userId, {
          state: 'failed',
          expiresAt: now() + SYNC_PREVIEW_TTL_MS,
          ...failure,
        });
    };
    const readAt = now();
    try {
      if (!read) return fail({ message: messages.failed });
      const fetched = await read();
      if (!fetched) return fail({ message: messages.notConnected });
      if (fetched.result !== 'ok' || !('snapshot' in fetched))
        return fail({ result: fetched.result });
      const { snapshot, connectedAt } = fetched;
      const { accountRef } = snapshot;
      // The store already refused a snapshot without the saved account. Fail closed anyway.
      if (snapshot.storageLocation !== location || !accountRef) return fail({ result: 'rejected' });
      await afterRead(userId, fetched);
      const { cashPositionId, preview } = await previewBrokerSnapshot(userId, location, snapshot);
      if (preview.applied || !('state' in preview) || !preview.state)
        return fail({ message: messages.replayed });
      if (!current()) return;
      hold(userId, {
        state: 'ready',
        previewState: preview.state,
        snapshot,
        cashPositionId,
        connectedAt,
        accountRef,
        expiresAt: now() + SYNC_PREVIEW_TTL_MS,
        unchanged: preview.unchanged,
        review: preview.review,
        cash: preview.cash,
        applying: false,
        readAt,
      });
    } catch (error) {
      // A reconcile refusal is fixed text plus the owner's own ticker. Anything else is not shown.
      if (error instanceof AppError && error.statusCode < 500)
        return fail({ message: error.message });
      logger.error('Broker sync preview failed', {
        location,
        name: error instanceof Error ? error.name : typeof error,
      });
      fail({ message: messages.failed });
    }
  }

  /**
   * Queues one read and preview. `reading`: this user's read is already waiting or running.
   * `busy`: another job holds the user's place in the queue.
   */
  function start(userId: string, read: ReadSnapshot, now: () => number = Date.now): PreviewStart {
    sweep(now());
    const session = sessions.get(userId);
    if (session?.state === 'reading') return 'reading';
    if (session?.state === 'ready' && session.applying) return 'busy';
    if (queue.has(userId)) return 'busy';
    const reading: Reading = { state: 'reading' };
    const outcome = queue.enqueue(userId, () => readAndPreview(userId, reading, read, now));
    if (outcome === 'full') return 'full';
    if (outcome === 'already-queued') return 'busy';
    sessions.set(userId, reading);
    return 'queued';
  }

  /**
   * Saves the reviewed preview. `previewState` is the state the owner reviewed. `readAt`
   * is when its read started, for the caller only: it is not part of the reply.
   */
  async function apply(userId: string, previewState: string, now = Date.now()) {
    const session = sessions.get(userId);
    if (!session || session.state !== 'ready') throw new AppError(messages.expired, 409);
    if (session.applying) throw new AppError(messages.applying, 409);
    if (session.expiresAt <= now) {
      sessions.delete(userId);
      throw new AppError(messages.expired, 409);
    }
    if (session.previewState !== previewState) throw new AppError(messages.stale, 409);
    session.applying = true;
    try {
      const saved = await applyBrokerSnapshot(
        userId,
        { ...session, location, held: config.held, disconnected: messages.disconnected },
        messages.failed
      );
      return {
        applied: true as const,
        ...saved,
        review: session.review,
        cash: session.cash,
        readAt: new Date(session.readAt),
      };
    } finally {
      // Saved or refused, this preview is spent: a refusal means the records or the
      // connection changed, so the owner reads the broker again.
      if (sessions.get(userId) === session) sessions.delete(userId);
    }
  }

  return {
    start,
    apply,
    status(userId: string, now = Date.now()): SyncSessionStatus {
      sweep(now);
      return statusOf(sessions.get(userId));
    },
    /** True while this user's read for a review is waiting or running. */
    reading: (userId: string) => sessions.get(userId)?.state === 'reading',
    /** Drops a waiting read or a held preview. */
    clear: (userId: string) => void sessions.delete(userId),
    /** For tests. */
    reset: () => sessions.clear(),
  };
}
