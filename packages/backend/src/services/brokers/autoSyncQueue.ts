import { dueBrokerSync } from '../../lib/brokerSyncSchedule.js';
import { prisma } from '../../lib/prisma.js';
import { hasAutoSyncClaim, type AutoSyncConnector } from './autoSyncRecord.js';
import { autoSyncBlocked, runAutoSync, type AutoSyncDeps } from './brokerAutoSync.js';
import { brokerKeyring } from './credentialCrypto.js';
import { ibkrFlexUserIds, tigerUserIds, IBKR_FLEX, TIGER_OAUTH } from './credentialStore.js';
import { flexJobQueue, tigerJobQueue, type FlexJobQueue } from './flexJobQueue.js';
import { tigerFetchDeps } from './tigerSync.js';

/**
 * The hourly tick of the daily automatic broker sync. It selects each connected user whose
 * sync time has come and queues one run per connector on that broker's job queue, so runs
 * go one at a time and never beside a check or a review read for the same user.
 */

export interface AutoSyncQueues {
  'ibkr-flex': FlexJobQueue;
  'tiger-oauth': FlexJobQueue;
}
const QUEUES: AutoSyncQueues = { 'ibkr-flex': flexJobQueue, 'tiger-oauth': tigerJobQueue };

/** The server's broker access. null: broker connections are off on this server. */
export function autoSyncDeps(): AutoSyncDeps | null {
  const keyring = brokerKeyring();
  if (!keyring) return null;
  return { keyring, tiger: tigerFetchDeps() };
}

/** Queues one run. A full queue is waited for. A user already in the queue waits a tick. */
async function enqueue(queue: FlexJobQueue, userId: string, job: () => Promise<void>) {
  let outcome = queue.enqueue(userId, job);
  while (outcome === 'full') {
    await queue.idle();
    outcome = queue.enqueue(userId, job);
  }
  return outcome === 'queued';
}

async function connectedUsers() {
  const [flex, tiger] = await Promise.all([ibkrFlexUserIds(), tigerUserIds()]);
  const connectors = new Map<string, AutoSyncConnector[]>();
  for (const userId of flex) connectors.set(userId, [IBKR_FLEX]);
  for (const userId of tiger)
    connectors.set(userId, [...(connectors.get(userId) ?? []), TIGER_OAUTH]);
  if (!connectors.size) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: [...connectors.keys()] } },
    select: { id: true, snapshotTimezone: true, brokerSyncHour: true },
  });
  return users.map((user) => ({ ...user, connectors: connectors.get(user.id) ?? [] }));
}

/** Queues every run due at `now`. Answers how many it queued. */
export async function queueDueBrokerSyncs(
  now: Date = new Date(),
  deps: AutoSyncDeps | null = autoSyncDeps(),
  queues: AutoSyncQueues = QUEUES
): Promise<number> {
  if (!deps) return 0;
  let queued = 0;
  for (const user of await connectedUsers()) {
    const due = dueBrokerSync(now, user);
    if (!due) continue;
    for (const connector of user.connectors) {
      if (autoSyncBlocked(user.id, connector, deps)) continue;
      if (await hasAutoSyncClaim(user.id, connector, due.scheduledLocalDate)) continue;
      const job = async () => {
        await runAutoSync(user.id, connector, due.scheduledLocalDate, deps);
      };
      if (await enqueue(queues[connector], user.id, job)) queued += 1;
    }
  }
  return queued;
}
