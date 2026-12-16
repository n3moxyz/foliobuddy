import { prisma } from '../../lib/prisma.js';
import { IBKR_FLEX, TIGER_OAUTH } from './credentialStore.js';

/**
 * The record of each daily automatic broker sync (table BrokerAutoSync). One row per user,
 * connector and scheduled local date. Its unique key is the claim, so two server instances
 * or a restart never run the same day twice. Rows hold fixed codes only.
 */

export const AUTO_SYNC_CONNECTORS = [IBKR_FLEX, TIGER_OAUTH] as const;
export type AutoSyncConnector = (typeof AUTO_SYNC_CONNECTORS)[number];

/**
 * `synced`: changes were saved. `no-change`: nothing new, or a read with no change was
 * saved to keep the sync time current. `needs-review`: nothing was saved; the owner
 * reviews. `reconnect`: the owner fixes the connection in Settings. `failed`: anything
 * else; the next day's run tries again.
 */
export const AUTO_SYNC_RESULTS = [
  'synced',
  'no-change',
  'needs-review',
  'reconnect',
  'failed',
] as const;
export type AutoSyncResult = (typeof AUTO_SYNC_RESULTS)[number];

export interface AutoSyncOutcome {
  result: AutoSyncResult;
  /** A fixed code, never broker text. */
  reason?: string;
  /** The checkpoint the run saved. */
  syncRunId?: string;
}

/** Records kept per user and connector. */
export const KEPT_AUTO_SYNCS = 30;
/** A run still marked running after this long was cut off by a restart. */
export const AUTO_SYNC_INTERRUPTED_MS = 2 * 3_600_000;

const RUNNING = 'running';

function isClaimConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/** True when this day's run is already claimed. The cheap check before queueing a run. */
export async function hasAutoSyncClaim(
  userId: string,
  connector: AutoSyncConnector,
  scheduledLocalDate: string
): Promise<boolean> {
  const row = await prisma.brokerAutoSync.findUnique({
    where: { userId_connector_scheduledLocalDate: { userId, connector, scheduledLocalDate } },
    select: { id: true },
  });
  return row !== null;
}

/** Claims this day's run. null: another instance or an earlier run already claimed it. */
export async function claimAutoSync(
  userId: string,
  connector: AutoSyncConnector,
  scheduledLocalDate: string
): Promise<string | null> {
  try {
    const row = await prisma.brokerAutoSync.create({
      data: { userId, connector, scheduledLocalDate, result: RUNNING },
      select: { id: true },
    });
    return row.id;
  } catch (error) {
    if (isClaimConflict(error)) return null;
    throw error;
  }
}

/** Records the run's outcome, then keeps only the newest records. */
export async function finishAutoSync(
  id: string,
  userId: string,
  connector: AutoSyncConnector,
  outcome: AutoSyncOutcome
): Promise<void> {
  await prisma.brokerAutoSync.update({
    where: { id, userId },
    data: {
      result: outcome.result,
      reason: outcome.reason ?? null,
      syncRunId: outcome.syncRunId ?? null,
      finishedAt: new Date(),
    },
  });
  const kept = await prisma.brokerAutoSync.findMany({
    where: { userId, connector },
    orderBy: { startedAt: 'desc' },
    skip: KEPT_AUTO_SYNCS - 1,
    take: 1,
    select: { startedAt: true },
  });
  if (kept.length)
    await prisma.brokerAutoSync.deleteMany({
      where: { userId, connector, startedAt: { lt: kept[0].startedAt } },
    });
}

/** What Portfolio and Settings show for the last automatic run of one connector. */
export interface AutoSyncStatus {
  result: AutoSyncResult | 'running';
  reason: string | null;
  /** When the run finished, or started while it runs. */
  at: string;
  runId: string | null;
  /** A needs-review run the owner has not saved or dismissed yet. */
  needsReview: boolean;
}

type Row = {
  result: string;
  reason: string | null;
  syncRunId: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  reviewedAt: Date | null;
};

export function autoSyncStatusOf(row: Row, now = Date.now()): AutoSyncStatus {
  const interrupted =
    row.result === RUNNING && now - row.startedAt.getTime() > AUTO_SYNC_INTERRUPTED_MS;
  const result = interrupted
    ? 'failed'
    : (AUTO_SYNC_RESULTS as readonly string[]).includes(row.result) || row.result === RUNNING
      ? (row.result as AutoSyncStatus['result'])
      : 'failed';
  return {
    result,
    reason: interrupted ? 'interrupted' : row.reason,
    at: (row.finishedAt ?? row.startedAt).toISOString(),
    runId: row.syncRunId,
    needsReview: result === 'needs-review' && row.reviewedAt === null,
  };
}

/** The last automatic run of each connector, or null when none ran yet. */
export async function latestAutoSyncs(
  userId: string,
  now = Date.now()
): Promise<Record<AutoSyncConnector, AutoSyncStatus | null>> {
  const latest = (connector: AutoSyncConnector) =>
    prisma.brokerAutoSync.findFirst({
      where: { userId, connector },
      orderBy: { startedAt: 'desc' },
      select: {
        result: true,
        reason: true,
        syncRunId: true,
        startedAt: true,
        finishedAt: true,
        reviewedAt: true,
      },
    });
  const [flex, tiger] = await Promise.all([latest(IBKR_FLEX), latest(TIGER_OAUTH)]);
  return {
    [IBKR_FLEX]: flex && autoSyncStatusOf(flex, now),
    [TIGER_OAUTH]: tiger && autoSyncStatusOf(tiger, now),
  };
}

/**
 * Marks waiting reviews as done. A dismiss passes no time and ends every waiting review. A
 * saved review passes when its read started: it ends only the reviews of runs that started
 * at or before that read, because a later run may have read newer broker data.
 */
export async function markAutoSyncReviewed(
  userId: string,
  connector: AutoSyncConnector,
  readAt?: Date
): Promise<void> {
  await prisma.brokerAutoSync.updateMany({
    where: {
      userId,
      connector,
      result: 'needs-review',
      reviewedAt: null,
      ...(readAt && { startedAt: { lte: readAt } }),
    },
    data: { reviewedAt: new Date() },
  });
}

/** Deletes a connector's records, when the owner disconnects it. */
export async function deleteAutoSyncs(userId: string, connector: AutoSyncConnector): Promise<void> {
  await prisma.brokerAutoSync.deleteMany({ where: { userId, connector } });
}
