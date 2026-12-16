import { navTransaction } from '../unitTrustNavService.js';
import { findOrCreateBrokerCashPosition } from '../brokerCashPosition.js';
import { ibkrRuns, restoreIbkr } from '../ibkrSyncService.js';
import {
  createSyncSessions,
  MAX_SYNC_PREVIEWS,
  SYNC_PREVIEW_TTL_MS,
  type PreviewStart,
  type SyncSessionStatus,
} from './brokerSyncSession.js';
import type { BrokerKeyring } from './credentialCrypto.js';
import {
  fetchStoredTigerSnapshot,
  tigerConnectionHeld,
  type TigerFetchDeps,
} from './credentialStore.js';
import { tigerJobQueue } from './flexJobQueue.js';
import { refreshTigerGrant, revokeTigerRefreshToken, tigerClientId } from './tigerAuth.js';
import { tigerOAuthConnector } from './tigerOAuth.js';

/**
 * Sync Tiger (Phase 3 step 3): one Tiger read goes through the IBKR pipeline, for the
 * owner's rows stored at `Tiger` only. Preview, review, apply, checkpoint, verify, restore.
 * The daily automatic sync (brokerAutoSync.ts) saves routine changes by itself. This review
 * is how the owner saves a run that needs review.
 *
 * The read runs on the Tiger job queue, never inside a request. Its snapshot stays in
 * server memory for a short time and never reaches the browser (brokerSyncSession.ts). A
 * second Tiger read could not replace that, because every read has a new time and so a
 * new preview state. A restart drops a waiting preview, and the owner reviews again.
 */

const TIGER = 'Tiger' as const;
/** A reviewed preview may be applied for this long after its Tiger read. */
export const TIGER_PREVIEW_TTL_MS = SYNC_PREVIEW_TTL_MS;
/** Held previews across all users. The oldest is dropped first. */
export const MAX_TIGER_PREVIEWS = MAX_SYNC_PREVIEWS;

const MESSAGES = {
  notConnected: 'Tiger is not connected, or the connection changed. Connect Tiger in Settings.',
  failed: 'The Tiger sync could not be prepared. Try again later.',
  replayed: 'This Tiger read was already saved. Sync again.',
  expired: 'This Tiger preview has expired. Sync again.',
  stale: 'This is not the latest Tiger preview. Sync again.',
  applying: 'This Tiger sync is already being saved. Wait a moment.',
  disconnected: 'Tiger was disconnected or connected again after this preview. Sync again.',
} as const;

/** What the owner sees. Never the snapshot, a token or a whole account id. */
export type TigerSyncStatus = SyncSessionStatus;

const sessions = createSyncSessions({
  location: TIGER,
  queue: tigerJobQueue,
  messages: MESSAGES,
  held: tigerConnectionHeld,
});

export function tigerSyncStatus(userId: string, now = Date.now()): TigerSyncStatus {
  return sessions.status(userId, now);
}

/** Drops a waiting read or a held preview: on cancel, disconnect, and when a login starts. */
export function clearTigerSync(userId: string): void {
  sessions.clear(userId);
}

/** For tests. */
export const resetTigerSync = () => sessions.reset();

/** The Tiger client calls, or null when this server has no Tiger client id. */
export function tigerFetchDeps(): TigerFetchDeps | null {
  const clientId = tigerClientId();
  if (!clientId) return null;
  return {
    refresh: (refreshToken) => refreshTigerGrant(clientId, refreshToken),
    revoke: (refreshToken) => revokeTigerRefreshToken(clientId, refreshToken),
    connector: tigerOAuthConnector,
  };
}

export type TigerPreviewStart = PreviewStart;

/**
 * Queues one Tiger read and preview. `reading`: this user's read is already waiting or
 * running. `busy`: a connection check holds the user's place in the queue.
 */
export function startTigerSyncPreview(
  userId: string,
  keyring: BrokerKeyring,
  deps: TigerFetchDeps | null = tigerFetchDeps(),
  now: () => number = Date.now
): TigerPreviewStart {
  const read = deps ? () => fetchStoredTigerSnapshot(userId, keyring, deps) : null;
  return sessions.start(userId, read, now);
}

/** True while this user's Tiger read for a sync is waiting or running. */
export function tigerSyncReading(userId: string): boolean {
  return sessions.reading(userId);
}

/**
 * Saves the reviewed preview. `previewState` is the state the owner reviewed. The write
 * runs only while the Tiger connection the snapshot came from is still in place, and only
 * when the saved rows still equal the ones the preview read. Then a second read checks
 * that the saved rows equal the new checkpoint.
 */
export async function applyTigerSync(userId: string, previewState: string, now = Date.now()) {
  return sessions.apply(userId, previewState, now);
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
