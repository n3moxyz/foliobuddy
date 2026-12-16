import { logger } from '../../lib/logger.js';
import { createSyncSessions, type PreviewStart } from './brokerSyncSession.js';
import type { BrokerKeyring } from './credentialCrypto.js';
import { fetchStoredIbkrFlexSnapshot, ibkrFlexConnectionHeld } from './credentialStore.js';
import { flexJobQueue } from './flexJobQueue.js';
import { saveStatementCosts } from './statementCosts.js';

/**
 * The IBKR review (Phase 2 step 4): one Flex report through the IBKR pipeline, for the
 * owner's rows stored at `IBKR`. The daily automatic sync saves routine changes by itself.
 * When it asks for a review, the owner reads the report again here, reviews the changes
 * and saves or dismisses them. The Mac (Codex) sync stays a manual backup.
 */

const MESSAGES = {
  notConnected:
    'IBKR Flex is not connected, or the connection changed. Connect IBKR Flex in Settings.',
  failed: 'The IBKR review could not be prepared. Try again later.',
  replayed: 'This IBKR report is already saved. Nothing new to review.',
  expired: 'This IBKR preview has expired. Review again.',
  stale: 'This is not the latest IBKR preview. Review again.',
  applying: 'This IBKR sync is already being saved. Wait a moment.',
  disconnected: 'IBKR Flex was disconnected or connected again after this preview. Review again.',
} as const;

/** IBKR limits Flex requests per token. A review reads one report. */
export const FLEX_REVIEW_COOLDOWN_MS = 30_000;
const lastStart = new Map<string, number>();

const sessions = createSyncSessions({
  location: 'IBKR',
  queue: flexJobQueue,
  messages: MESSAGES,
  held: ibkrFlexConnectionHeld,
  // The Mac backup sync reads the newest statement costs, so each report keeps them current.
  afterRead: async (userId, fetched) => {
    const result = await saveStatementCosts(userId, fetched.snapshot, fetched.connectedAt);
    logger.info('IBKR Flex statement costs', { result });
  },
});

export const ibkrFlexSyncStatus = sessions.status;
export const ibkrFlexSyncReading = sessions.reading;
export const clearIbkrFlexSync = sessions.clear;
export const applyIbkrFlexSync = sessions.apply;

/** For tests. */
export function resetIbkrFlexSync() {
  sessions.reset();
  lastStart.clear();
}

/**
 * Queues one Flex read and its preview. `cooldown`: a review read started a moment ago.
 * `busy`: a check or the automatic sync holds the user's place in the queue.
 */
export function startIbkrFlexSyncPreview(
  userId: string,
  keyring: BrokerKeyring,
  now: () => number = Date.now
): PreviewStart | 'cooldown' {
  if (sessions.reading(userId)) return 'reading';
  const last = lastStart.get(userId);
  if (last !== undefined && now() - last < FLEX_REVIEW_COOLDOWN_MS) return 'cooldown';
  const outcome = sessions.start(userId, () => fetchStoredIbkrFlexSnapshot(userId, keyring), now);
  if (outcome === 'queued') lastStart.set(userId, now());
  return outcome;
}
