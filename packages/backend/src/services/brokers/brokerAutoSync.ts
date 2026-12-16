import { isAdminUser } from '../../lib/authorization.js';
import { logger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errorHandler.js';
import { latestRunState, StaleBrokerReadError, type SyncLocation } from '../ibkrSyncService.js';
import { navTransaction } from '../unitTrustNavService.js';
import {
  classifyAutoSync,
  needsReconnect,
  type AutoSyncFacts,
  type ReviewReason,
} from './autoSyncPolicy.js';
import {
  claimAutoSync,
  finishAutoSync,
  type AutoSyncConnector,
  type AutoSyncOutcome,
} from './autoSyncRecord.js';
import {
  applyBrokerSnapshot,
  BrokerDisconnectedError,
  previewBrokerSnapshot,
  type ConnectionHeld,
  type HeldPreview,
  type SyncTx,
} from './brokerSyncSession.js';
import type { BrokerKeyring } from './credentialCrypto.js';
import {
  fetchStoredIbkrFlexSnapshot,
  fetchStoredTigerSnapshot,
  ibkrFlexConnectionHeld,
  tigerConnectionHeld,
  IBKR_FLEX,
  type StoredFetch,
  type TigerFetchDeps,
} from './credentialStore.js';
import type { BrokerSnapshot } from './snapshot.js';
import { saveStatementCosts } from './statementCosts.js';
import { tigerLogins } from './tigerConnection.js';

/**
 * The daily automatic broker sync for one user and one connector. It reads the broker,
 * previews the read through the same reconcile as a manual sync, and saves it only when
 * every change is routine (autoSyncPolicy.ts). Anything else saves nothing and records
 * `needs-review`: the owner then reviews it on the broker's group in Portfolio.
 *
 * Fail closed: every error saves nothing. Logs hold fixed codes and class names only.
 */

interface Broker {
  location: SyncLocation;
  held: ConnectionHeld;
}
const BROKERS: Record<AutoSyncConnector, Broker> = {
  'ibkr-flex': { location: 'IBKR', held: ibkrFlexConnectionHeld },
  'tiger-oauth': { location: 'Tiger', held: tigerConnectionHeld },
};

export interface AutoSyncDeps {
  keyring: BrokerKeyring;
  /** Tiger's client calls. null: this server cannot read Tiger. */
  tiger: TigerFetchDeps | null;
}

/**
 * Why this user's run waits for a later tick, or null when it may run now. The scheduled
 * Tiger run is limited to `ADMIN_USER_IDS`, like a manual Tiger sync.
 */
export function autoSyncBlocked(
  userId: string,
  connector: AutoSyncConnector,
  deps: AutoSyncDeps
): 'not-allowed' | 'not-available' | 'login' | null {
  if (connector === IBKR_FLEX) return null;
  if (!isAdminUser(userId)) return 'not-allowed';
  if (!deps.tiger) return 'not-available';
  // A login may replace the credential. The run waits for the next tick.
  const login = tigerLogins.status(userId)?.state;
  if (login === 'pending' || login === 'choosing' || tigerLogins.isStarting(userId)) return 'login';
  return null;
}

function read(userId: string, connector: AutoSyncConnector, deps: AutoSyncDeps) {
  if (connector === IBKR_FLEX) return fetchStoredIbkrFlexSnapshot(userId, deps.keyring);
  return fetchStoredTigerSnapshot(userId, deps.keyring, deps.tiger!);
}

/** The facts changed between the decision and the save. The save's transaction saved nothing. */
class AutoSyncReviewError extends Error {
  constructor(readonly reason: ReviewReason) {
    super('The automatic sync needs a review');
    this.name = 'AutoSyncReviewError';
  }
}

/**
 * The database facts the decision needs: how the rows relate to the newest sync run, and
 * which assets also have a "Held for Others" row at the location. Any storage type counts.
 * Sequential: both reads share one transaction. Exported for the real-Postgres CI check.
 */
export async function autoSyncFacts(
  tx: SyncTx,
  userId: string,
  location: SyncLocation
): Promise<AutoSyncFacts> {
  const latest = await latestRunState(tx, userId, location);
  const custody = await tx.position.findMany({
    where: { userId, storageLocation: location, custodyOf: { not: null } },
    select: { assetId: true },
  });
  return { latest, custodyAssetIds: new Set(custody.map((row) => row.assetId)) };
}

/**
 * Decides again inside the save's transaction, so an owner edit, an undo or a new custody
 * row that lands after the first decision stops the save. The preview's rows are bound by
 * its state, so only the facts can change.
 */
function decideAgain(
  userId: string,
  location: SyncLocation,
  snapshot: BrokerSnapshot,
  preview: HeldPreview
) {
  return async (tx: SyncTx) => {
    const decision = classifyAutoSync(snapshot, preview, await autoSyncFacts(tx, userId, location));
    if (!decision.routine) throw new AutoSyncReviewError(decision.reason);
  };
}

/** A refusal from the reconcile or the apply, as a fixed outcome. Rethrows anything else. */
function refusal(error: unknown): AutoSyncOutcome {
  if (error instanceof AutoSyncReviewError) return { result: 'needs-review', reason: error.reason };
  if (error instanceof StaleBrokerReadError) return { result: 'no-change', reason: 'stale' };
  if (error instanceof BrokerDisconnectedError) return { result: 'failed', reason: 'disconnected' };
  if (error instanceof AppError && error.statusCode < 500)
    return { result: 'needs-review', reason: 'refused' };
  throw error;
}

/** Previews the read and saves it only when every change is routine. */
async function reconcile(
  userId: string,
  broker: Broker,
  snapshot: BrokerSnapshot,
  connectedAt: Date
): Promise<AutoSyncOutcome> {
  let previewed: Awaited<ReturnType<typeof previewBrokerSnapshot>>;
  try {
    previewed = await previewBrokerSnapshot(userId, broker.location, snapshot);
  } catch (error) {
    return refusal(error);
  }
  const { preview, cashPositionId } = previewed;
  // The same read was saved before: nothing new since the last run.
  if (preview.applied || !('state' in preview) || !preview.state)
    return { result: 'no-change', reason: 'already-saved' };
  const facts = await navTransaction((tx) => autoSyncFacts(tx, userId, broker.location));
  const decision = classifyAutoSync(snapshot, preview, facts);
  if (!decision.routine) return { result: 'needs-review', reason: decision.reason };
  try {
    const saved = await applyBrokerSnapshot(
      userId,
      {
        location: broker.location,
        snapshot,
        cashPositionId,
        previewState: preview.state,
        connectedAt,
        accountRef: snapshot.accountRef!,
        held: broker.held,
        disconnected: 'disconnected',
        guard: decideAgain(userId, broker.location, snapshot, preview),
      },
      'failed'
    );
    // Saved, but a second read differs: something changed the rows right after. Review.
    if (!saved.verified)
      return { result: 'needs-review', reason: 'unverified', syncRunId: saved.runId };
    return { result: saved.unchanged ? 'no-change' : 'synced', syncRunId: saved.runId };
  } catch (error) {
    return refusal(error);
  }
}

/** Flex only: keeps the statement costs the Mac backup sync uses current. Never fatal. */
async function saveCosts(userId: string, snapshot: BrokerSnapshot, connectedAt: Date) {
  try {
    await saveStatementCosts(userId, snapshot, connectedAt);
  } catch (error) {
    logger.error('Automatic broker sync: statement costs failed', {
      name: error instanceof Error ? error.name : typeof error,
    });
  }
}

/** One read and, when routine, one save. Never throws for a broker or reconcile refusal. */
export async function syncOnce(
  userId: string,
  connector: AutoSyncConnector,
  deps: AutoSyncDeps
): Promise<AutoSyncOutcome> {
  const broker = BROKERS[connector];
  const fetched: StoredFetch | null = await read(userId, connector, deps);
  // No saved connection, or it changed during the read.
  if (!fetched) return { result: 'reconnect', reason: 'not-connected' };
  if (fetched.result !== 'ok' || !('snapshot' in fetched))
    return {
      result: needsReconnect(fetched.result) ? 'reconnect' : 'failed',
      reason: fetched.result,
    };
  const { snapshot, connectedAt } = fetched;
  // The store already refused a read without the saved account. Fail closed anyway.
  if (snapshot.storageLocation !== broker.location || !snapshot.accountRef)
    return { result: 'failed', reason: 'rejected' };
  if (connector === IBKR_FLEX) await saveCosts(userId, snapshot, connectedAt);
  return reconcile(userId, broker, snapshot, connectedAt);
}

/**
 * Claims and runs this day's sync. `claimed`: another instance or an earlier run has it.
 * `blocked`: it waits for a later tick, with no claim. Runs on the broker's job queue.
 */
export async function runAutoSync(
  userId: string,
  connector: AutoSyncConnector,
  scheduledLocalDate: string,
  deps: AutoSyncDeps
): Promise<AutoSyncOutcome | 'claimed' | 'blocked'> {
  if (autoSyncBlocked(userId, connector, deps)) return 'blocked';
  const id = await claimAutoSync(userId, connector, scheduledLocalDate);
  if (!id) return 'claimed';
  let outcome: AutoSyncOutcome;
  try {
    outcome = await syncOnce(userId, connector, deps);
  } catch (error) {
    // Fail closed: nothing was saved, or the save's own transaction rolled back.
    logger.error('Automatic broker sync failed', {
      connector,
      name: error instanceof Error ? error.name : typeof error,
    });
    outcome = { result: 'failed', reason: 'error' };
  }
  await finishAutoSync(id, userId, connector, outcome);
  logger.info('Automatic broker sync', {
    connector,
    result: outcome.result,
    ...(outcome.reason && { reason: outcome.reason }),
  });
  return outcome;
}
