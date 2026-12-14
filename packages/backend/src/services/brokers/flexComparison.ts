import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { brokerKeyring, type BrokerKeyring } from './credentialCrypto.js';
import {
  IBKR_FLEX,
  fetchStoredIbkrFlexSnapshot,
  ibkrFlexUserIds,
  whileIbkrFlexConnected,
  type Transaction,
} from './credentialStore.js';
import { flexJobQueue, type FlexJobQueue } from './flexJobQueue.js';
import { ibkrCaptureSnapshot } from './ibkrCodex.js';
import type { BrokerSnapshot } from './snapshot.js';
import { saveStatementCosts } from './statementCosts.js';
import {
  compareFlexWithCodex,
  type ComparisonResult,
  type SnapshotComparison,
} from './snapshotComparison.js';

/**
 * Phase 2 step 3: each Flex check compares its report with the Codex sync closest to it,
 * and stores the result. It also saves the report's statement costs, which the next IBKR
 * sync uses (statementCosts.ts). Nothing here writes to positions. Details hold the
 * differing symbols, quantities and cash, so they never go to a log.
 */

/** A Codex sync further than this from the Flex close would compare too little. */
export const MAX_SYNC_DISTANCE_MS = 48 * 3_600_000;
/** Comparisons kept per user. The 3-day check needs three. */
export const MAX_COMPARISONS = 30;
/** Runs read on each side of the Flex close. The Codex worker syncs about once a day. */
const CANDIDATE_RUNS = 10;
/** A run is saved a few minutes after its capture. */
const RUN_SAVE_MARGIN_MS = 3_600_000;
/** The daily job runs up to a day after the Flex close it compares. */
const REPORT_DELAY_MS = 24 * 3_600_000;

const captureTimes = z.object({ second: z.object({ capturedAt: z.string().datetime() }) });

interface CodexRead {
  runId: string;
  snapshot: BrokerSnapshot;
}

/** Codex syncs saved within reach of `at`: the nearest few on each side. */
async function candidateRuns(userId: string, at: number) {
  const reach = MAX_SYNC_DISTANCE_MS + RUN_SAVE_MARGIN_MS;
  const select = { id: true, source: true } as const;
  const [before, after] = await Promise.all([
    prisma.ibkrSyncRun.findMany({
      where: {
        userId,
        kind: 'sync',
        storageLocation: 'IBKR',
        createdAt: { gte: new Date(at - reach), lte: new Date(at) },
      },
      orderBy: { createdAt: 'desc' },
      take: CANDIDATE_RUNS,
      select,
    }),
    prisma.ibkrSyncRun.findMany({
      where: {
        userId,
        kind: 'sync',
        storageLocation: 'IBKR',
        createdAt: { gt: new Date(at), lte: new Date(at + reach) },
      },
      orderBy: { createdAt: 'asc' },
      take: CANDIDATE_RUNS,
      select,
    }),
  ]);
  return [...before, ...after];
}

/**
 * The Codex sync whose capture is closest in time to `at`, within the allowed distance.
 * A stored capture that no longer validates is skipped for the next closest.
 */
async function closestCodexRead(userId: string, at: number): Promise<CodexRead | null> {
  const timed = (await candidateRuns(userId, at)).flatMap((run) => {
    const parsed = captureTimes.safeParse(run.source);
    if (!parsed.success) return [];
    const readAt = Date.parse(parsed.data.second.capturedAt);
    const distance = Math.abs(readAt - at);
    return distance <= MAX_SYNC_DISTANCE_MS ? [{ run, readAt, distance }] : [];
  });
  for (const { run, readAt } of timed.sort((a, b) => a.distance - b.distance)) {
    try {
      // Validates the stored capture again, at the time it was read.
      return { runId: run.id, snapshot: ibkrCaptureSnapshot(run.source, readAt) };
    } catch (error) {
      logger.warn('IBKR Flex comparison skipped an unreadable sync', {
        name: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return null;
}

async function pruneComparisons(tx: Transaction, userId: string): Promise<void> {
  const old = await tx.brokerComparison.findMany({
    where: { userId, connector: IBKR_FLEX },
    orderBy: [{ flexAsOf: 'desc' }, { createdAt: 'desc' }],
    skip: MAX_COMPARISONS,
    select: { id: true },
  });
  if (old.length)
    await tx.brokerComparison.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
}

/** A stored comparison's result, or why nothing was stored. */
export type ComparisonOutcome = ComparisonResult | 'no-recent-sync' | 'disconnected';

/**
 * Compares a Flex snapshot with the closest Codex sync and stores the result. The same
 * report and sync compared again replace the earlier row. Stores nothing when no Codex
 * sync is close enough, or when the connection the snapshot came from has ended.
 */
export async function recordFlexComparison(
  userId: string,
  flex: BrokerSnapshot,
  connectedAt: Date
): Promise<ComparisonOutcome> {
  const codex = await closestCodexRead(userId, Date.parse(flex.asOf));
  if (!codex) return 'no-recent-sync';
  const details = compareFlexWithCodex(flex, codex.snapshot);
  const key = {
    userId,
    connector: IBKR_FLEX,
    flexAsOf: new Date(flex.asOf),
    codexRunId: codex.runId,
  };
  const data = {
    codexAsOf: new Date(details.codexAsOf),
    result: details.result,
    details: details as unknown as Prisma.InputJsonValue,
  };
  // A disconnect during the comparison must not leave this account's row for the next one.
  const stored = await whileIbkrFlexConnected(userId, connectedAt, async (tx) => {
    await tx.brokerComparison.upsert({
      where: { userId_connector_flexAsOf_codexRunId: key },
      create: { ...key, ...data },
      update: data,
    });
    await pruneComparisons(tx, userId);
  });
  return stored ? details.result : 'disconnected';
}

/**
 * One Flex check: fetches the report, records the connection result and, on success,
 * saves its statement costs and stores a comparison. Run it only through the Flex job queue.
 */
export async function checkIbkrFlex(userId: string, keyring: BrokerKeyring): Promise<void> {
  const fetched = await fetchStoredIbkrFlexSnapshot(userId, keyring);
  if (!fetched || !('snapshot' in fetched)) return;
  try {
    const result = await saveStatementCosts(userId, fetched.snapshot, fetched.connectedAt);
    logger.info('IBKR Flex statement costs', { result });
  } catch (error) {
    // The class name only: a message could name a holding.
    logger.error('IBKR Flex statement costs failed', {
      name: error instanceof Error ? error.name : typeof error,
    });
  }
  try {
    const result = await recordFlexComparison(userId, fetched.snapshot, fetched.connectedAt);
    logger.info('IBKR Flex comparison', { result });
  } catch (error) {
    // The class name only: a message could name a holding.
    logger.error('IBKR Flex comparison failed', {
      name: error instanceof Error ? error.name : typeof error,
    });
  }
}

export interface StoredComparison {
  id: string;
  flexAsOf: string;
  codexAsOf: string;
  result: ComparisonResult;
  createdAt: string;
  details: SnapshotComparison;
}

/** Deletes the user's comparisons, so a reconnected account starts a new check. */
export async function deleteFlexComparisons(userId: string): Promise<void> {
  await prisma.brokerComparison.deleteMany({ where: { userId, connector: IBKR_FLEX } });
}

/** The user's stored comparisons, newest report first. */
export async function listFlexComparisons(userId: string): Promise<StoredComparison[]> {
  const rows = await prisma.brokerComparison.findMany({
    where: { userId, connector: IBKR_FLEX },
    orderBy: [{ flexAsOf: 'desc' }, { createdAt: 'desc' }],
    take: MAX_COMPARISONS,
    select: {
      id: true,
      flexAsOf: true,
      codexAsOf: true,
      result: true,
      details: true,
      createdAt: true,
    },
  });
  return rows.map((row) => ({
    id: row.id,
    flexAsOf: row.flexAsOf.toISOString(),
    codexAsOf: row.codexAsOf.toISOString(),
    result: row.result as ComparisonResult,
    createdAt: row.createdAt.toISOString(),
    details: row.details as unknown as SnapshotComparison,
  }));
}

/**
 * Queues one Flex check for each user with a saved token and a recent Codex sync. A user
 * with a check already waiting keeps that one. When the queue is full, waits for it to
 * drain, so no user loses the day's check. Returns how many were queued.
 */
export async function queueDailyFlexComparisons(
  keyring: BrokerKeyring | null = brokerKeyring(),
  queue: FlexJobQueue = flexJobQueue,
  now = Date.now()
): Promise<number> {
  if (!keyring) return 0;
  let queued = 0;
  for (const userId of await ibkrFlexUserIds()) {
    const since = now - REPORT_DELAY_MS - MAX_SYNC_DISTANCE_MS;
    const recent = await prisma.ibkrSyncRun.findFirst({
      where: { userId, kind: 'sync', storageLocation: 'IBKR', createdAt: { gte: new Date(since) } },
      select: { id: true },
    });
    if (!recent) continue;
    const job = () => checkIbkrFlex(userId, keyring);
    let outcome = queue.enqueue(userId, job);
    while (outcome === 'full') {
      await queue.idle();
      outcome = queue.enqueue(userId, job);
    }
    if (outcome === 'queued') queued += 1;
  }
  return queued;
}
