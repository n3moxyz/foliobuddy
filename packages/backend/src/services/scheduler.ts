import cron from 'node-cron';
import { priceService } from './priceService.js';
import { snapshotService } from './snapshotService.js';
import { socketService } from './socketService.js';
import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { upsertUsdRates } from './fxRateService.js';
import { configureKnownUnitTrusts } from './unitTrustNavService.js';
import { pruneXPosts, xPostCollector } from './news/xCollector.js';
import { getXNewsSources, isXCollectionConfigured } from './news/xSources.js';
import { queueDueBrokerSyncs } from './brokers/autoSyncQueue.js';
import { brokerKeyring } from './brokers/credentialCrypto.js';
import type { ProviderName } from './providers/types.js';
import {
  getLocalParts,
  isSnapshotHourNow,
  localDayBounds,
  resolvePreference,
  scheduledSnapshotAt,
} from '../lib/snapshotSchedule.js';

const SNAPSHOT_USER_SELECT = { id: true, snapshotHour: true, snapshotTimezone: true } as const;

type SnapshotUser = {
  id: string;
  snapshotHour: number;
  snapshotTimezone: string;
};

function scheduledLocalDate(user: SnapshotUser, now: Date): string {
  const { timeZone } = resolvePreference(user);
  const local = getLocalParts(now, timeZone);
  return `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;
}

function isScheduledSnapshotConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'P2002') {
    return false;
  }
  const target =
    'meta' in error && error.meta && typeof error.meta === 'object' && 'target' in error.meta
      ? error.meta.target
      : null;
  return Array.isArray(target) && target.includes('scheduledLocalDate');
}

/**
 * True when the user already has a snapshot of `snapshotType` inside their local
 * calendar day containing `now`. This is the cheap duplicate guard; the database
 * `scheduledLocalDate` uniqueness constraint closes cross-process races at insert.
 */
async function hasSnapshotForLocalDay(
  user: SnapshotUser,
  snapshotType: 'DAILY' | 'WEEKLY' | 'MONTHLY',
  now: Date
): Promise<boolean> {
  const { timeZone } = resolvePreference(user);
  const { start, end } = localDayBounds(now, timeZone);
  const existing = await prisma.snapshot.findFirst({
    where: {
      userId: user.id,
      snapshotType,
      timestamp: { gte: start, lt: end },
    },
    select: { id: true },
  });
  return existing !== null;
}

async function createSnapshotOnce(
  user: SnapshotUser,
  snapshotType: 'DAILY' | 'WEEKLY' | 'MONTHLY',
  now: Date,
  reason: string
): Promise<void> {
  try {
    if (await hasSnapshotForLocalDay(user, snapshotType, now)) {
      logger.info(`[Snapshot] ${snapshotType} snapshot already exists today for user ${user.id}`);
      return;
    }
    const snapshotId = await snapshotService.createSnapshot(
      user.id,
      snapshotType,
      scheduledLocalDate(user, now)
    );
    logger.info(
      `[Snapshot] Created ${reason} ${snapshotType} snapshot ${snapshotId} for user ${user.id}`
    );
  } catch (error) {
    if (isScheduledSnapshotConflict(error)) {
      logger.info(`[Snapshot] ${snapshotType} snapshot already claimed today for user ${user.id}`);
      return;
    }
    logger.error(`[Snapshot] Error creating ${snapshotType} snapshot for user ${user.id}:`, error);
  }
}

/**
 * Check and create missing daily snapshots on server startup.
 * For each user: if their scheduled snapshot time for today (in their timezone)
 * has already passed and no DAILY snapshot exists for that local day, create one.
 */
export async function createMissingSnapshots(): Promise<void> {
  try {
    logger.info('[Snapshot] Checking for missing daily snapshots...');

    const now = new Date();
    const users = await prisma.user.findMany({ select: SNAPSHOT_USER_SELECT });

    if (users.length === 0) {
      logger.info('[Snapshot] No users found, skipping catch-up');
      return;
    }

    for (const user of users) {
      const { hour, timeZone } = resolvePreference(user);
      if (now < scheduledSnapshotAt(now, timeZone, hour)) {
        logger.info(
          `[Snapshot] User ${user.id}: scheduled ${hour}:00 ${timeZone} not due yet - skipping catch-up`
        );
        continue;
      }
      await createSnapshotOnce(user, 'DAILY', now, 'catch-up');
    }

    logger.info('[Snapshot] Catch-up check complete');
  } catch (error) {
    logger.error('[Snapshot] Error in catch-up process:', error);
  }
}

async function runProviderRefresh(provider: ProviderName, logTag: string): Promise<void> {
  try {
    logger.info(`${logTag} Starting...`);
    const result = await priceService.refreshAllPrices(provider);
    logger.info(`${logTag} Updated ${result.updated} prices, ${result.errors} errors`);

    await priceService.updatePositionValues(result.changedAssetIds);

    socketService.broadcastPriceUpdate(result.updated);

    if (result.changedAssetIds.length === 0) return;

    const usersWithPositions = await prisma.user.findMany({
      where: { positions: { some: { assetId: { in: result.changedAssetIds } } } },
      select: { id: true },
    });

    for (const user of usersWithPositions) {
      socketService.broadcastPortfolioUpdate(user.id);
    }
  } catch (error) {
    logger.error(`${logTag} Error:`, error);
  }
}

/**
 * Start the crypto price refresh job (every 60 seconds via CoinGecko)
 */
export function startPriceRefreshJob(): void {
  logger.info('📈 Starting crypto price refresh scheduler (1min)');
  cron.schedule('* * * * *', () => runProviderRefresh('coingecko', '[Price Refresh Crypto]'));
}

/**
 * Start the equities price refresh job (every 15 minutes via Yahoo Finance)
 */
export function startEquityRefreshJob(): void {
  logger.info('🏦 Starting equities price refresh scheduler (15min)');
  cron.schedule('*/15 * * * *', () => runProviderRefresh('yahoo', '[Price Refresh Equities]'));
}

export async function refreshFundManagerNavs(): Promise<void> {
  try {
    await configureKnownUnitTrusts(true);
  } catch (error) {
    logger.error('[Daily NAV] Configuration failed; continuing established feeds', error);
  }
  await runProviderRefresh('fund-manager', '[Daily NAV]');
}

export function startFundManagerNavJob(): void {
  // Hourly polling picks up the manager's next published dealing-day NAV.
  cron.schedule('5 * * * *', () => refreshFundManagerNavs());
  void refreshFundManagerNavs();
}

/**
 * Run one hourly snapshot tick: every user whose local wall-clock hour equals
 * their configured snapshot hour gets a DAILY snapshot, plus WEEKLY on their
 * local Sunday and MONTHLY on their local 1st. Exported for tests.
 */
export async function runSnapshotTick(now: Date = new Date()): Promise<void> {
  try {
    const users = await prisma.user.findMany({ select: SNAPSHOT_USER_SELECT });
    const due = users.filter((user) => isSnapshotHourNow(now, user));

    if (due.length === 0) {
      logger.debug(`[Snapshot] Hourly tick: no users due at ${now.toISOString()}`);
      return;
    }

    logger.info(`[Snapshot] Hourly tick: ${due.length} user(s) due`);

    for (const user of due) {
      await createSnapshotOnce(user, 'DAILY', now, 'daily');

      const { timeZone } = resolvePreference(user);
      const local = getLocalParts(now, timeZone);

      if (local.weekday === 0) {
        await createSnapshotOnce(user, 'WEEKLY', now, 'weekly');
      }
      if (local.day === 1) {
        await createSnapshotOnce(user, 'MONTHLY', now, 'monthly');
      }
    }
  } catch (error) {
    logger.error('[Snapshot] Error:', error);
  }
}

/**
 * Start the snapshot job. Ticks at the top of every hour (UTC) and lets each
 * user's stored hour + timezone decide whether they are due — replaces the old
 * single global 5am Asia/Singapore cron. Defaults reproduce that schedule.
 */
export function startSnapshotJob(): void {
  logger.info('📸 Starting snapshot scheduler (hourly tick, per-user local hour)');
  cron.schedule('0 * * * *', () => runSnapshotTick());
}

/**
 * Update FX rates (runs every hour)
 */
export function startFxRateJob(): void {
  logger.info('💱 Starting FX rate scheduler');

  const refresh = async () => {
    try {
      logger.info('[FX Rates] Fetching rates...');
      const rates = await priceService.getExchangeRates();

      if (rates) {
        const updatedRates = await upsertUsdRates(rates);

        logger.info(
          `[FX Rates] Updated ${updatedRates.map((rate) => `${rate.fromCcy}/${rate.toCcy}=${rate.rate}`).join(', ')}`
        );
      }
    } catch (error) {
      logger.error('[FX Rates] Error:', error);
    }
  };
  // Populate newly supported pairs and revalue existing cash after deployment.
  void refresh();
  cron.schedule('0 * * * *', refresh);
}

async function runXPostCollection(): Promise<void> {
  try {
    const result = await xPostCollector.collect();
    const summary = `${result.stored} new posts, ${result.calls} calls, ${result.failedBatches} failed batches`;
    if (result.stored > 0 || result.failedBatches > 0) logger.info(`[XPosts] ${summary}`);
    else logger.debug(`[XPosts] ${summary} (${result.status})`);
  } catch (error) {
    logger.error('[XPosts] Collection error:', error);
  }
}

/**
 * Start the daily X-post prune, always, and the X news collector (every 15
 * minutes, offset from the equities refresh). The collector is off unless
 * TWITTERAPI_IO_KEY and X_NEWS_SOURCES are both set — /news works unchanged
 * without them.
 */
export function startXPostJobs(): void {
  // The prune runs even with collection off: posts stored while it was on
  // must still age out on the 60-day schedule after the key or roster goes.
  cron.schedule('20 3 * * *', async () => {
    try {
      logger.info(`[XPosts] Pruned ${await pruneXPosts()} posts past retention`);
    } catch (error) {
      logger.error('[XPosts] Prune error:', error);
    }
  });
  if (!isXCollectionConfigured()) {
    logger.info('📰 X news collector off (TWITTERAPI_IO_KEY or X_NEWS_SOURCES not set)');
    return;
  }
  logger.info(`📰 Starting X news collector (${getXNewsSources().sources.length} handles, 15min)`);
  // No run at boot: the call budget and pauses live in memory, so a crash loop
  // or overlapping deploy containers must not each get a free extra pass. The
  // next quarter-hour tick catches up (each batch resumes from its newest post).
  cron.schedule('7,22,37,52 * * * *', () => runXPostCollection());
}

/**
 * The daily automatic broker sync (IBKR Flex and Tiger), hourly at minute 10 UTC. Each tick
 * queues the users whose local sync hour has come (lib/brokerSyncSchedule.ts). It replaces
 * the daily Flex vs Codex comparison: a Flex check from Settings still compares. Off when
 * broker connections are off.
 */
export const BROKER_SYNC_CRON = '10 * * * *';

let brokerSyncTicking = false;

/** One tick. A tick still waiting for a full queue makes the next one skip. For tests. */
export async function runBrokerSyncTick(now: Date = new Date()): Promise<void> {
  if (brokerSyncTicking) return;
  brokerSyncTicking = true;
  try {
    const count = await queueDueBrokerSyncs(now);
    if (count) logger.info('[Broker Sync] Queued automatic syncs', { count });
  } catch (error) {
    // The class name only, like every broker log line.
    logger.error('[Broker Sync] Error', {
      name: error instanceof Error ? error.name : typeof error,
    });
  } finally {
    brokerSyncTicking = false;
  }
}

export function startBrokerSyncJob(): void {
  if (!brokerKeyring()) {
    logger.info('Automatic broker sync off (BROKER_TOKEN_KEY not set)');
    return;
  }
  // Explicit, so a TZ setting on the server cannot move the tick.
  cron.schedule(BROKER_SYNC_CRON, () => runBrokerSyncTick(), { timezone: 'UTC' });
}

/**
 * Start the price history cleanup job (daily at 2am UTC)
 * Deletes PriceHistory entries older than 90 days
 */
export function startPriceHistoryCleanupJob(): void {
  logger.info('🧹 Starting price history cleanup scheduler');

  cron.schedule('0 2 * * *', async () => {
    try {
      logger.info('[Price History Cleanup] Starting...');

      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

      const result = await prisma.priceHistory.deleteMany({
        where: {
          timestamp: { lt: ninetyDaysAgo },
          // Keep manual NAV entries indefinitely — unit-trust history would otherwise go stale
          source: { notIn: ['manual', 'fund-manager'] },
        },
      });

      logger.info(`[Price History Cleanup] Deleted ${result.count} entries older than 90 days`);
    } catch (error) {
      logger.error('[Price History Cleanup] Error:', error);
    }
  });
}
