/**
 * Real PostgreSQL check of the daily automatic broker sync: the migration, the daily claim
 * (the unique index closes the race between two instances), the record lifecycle, the
 * facts the decision reads (newest run, owner edits, undo, custody), and one routine save
 * and one needs-review run through the real reconcile. Fictional holdings only. Never
 * production. CI runs it after `prisma migrate deploy`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma, basePrisma } from '../src/lib/prisma.js';
import { classifyAutoSync } from '../src/services/brokers/autoSyncPolicy.js';
import { autoSyncFacts } from '../src/services/brokers/brokerAutoSync.js';
import {
  claimAutoSync,
  deleteAutoSyncs,
  finishAutoSync,
  latestAutoSyncs,
  markAutoSyncReviewed,
} from '../src/services/brokers/autoSyncRecord.js';
import {
  applyBrokerSnapshot,
  previewBrokerSnapshot,
  type HeldPreview,
} from '../src/services/brokers/brokerSyncSession.js';
import type { BrokerSnapshot } from '../src/services/brokers/snapshot.js';
import { tigerCashPosition } from '../src/services/brokers/tigerSync.js';
import { restoreIbkr } from '../src/services/ibkrSyncService.js';
import { navTransaction } from '../src/services/unitTrustNavService.js';

const url = new URL(process.env.DATABASE_URL ?? '');
assert(
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.pathname.slice(1) === 'foliobuddy_nav_test',
  'Automatic sync verification requires an isolated local test database'
);

const owner = `auto-sync-test-${randomUUID()}`;
const other = `${owner}-other`;
const ticker = `A${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
const LAST_SYNC = new Date('2026-12-14T03:00:00.000Z');
const FIRST_READ = new Date('2026-12-14T15:00:00.000Z');
const READ = new Date('2026-12-15T03:00:00.000Z');
const usdCashAssets = () =>
  prisma.asset.findMany({ where: { symbol: 'USD', category: 'CASH' }, select: { id: true } });
const cashAssetsBefore = new Set((await usdCashAssets()).map((asset) => asset.id));

function snapshot(
  quantity: number,
  options: { at?: Date; cost?: number; executions?: BrokerSnapshot['executions'] } = {}
): BrokerSnapshot {
  const at = options.at ?? READ;
  return {
    version: 1,
    source: 'tiger-oauth',
    storageLocation: 'Tiger',
    readStartedAt: at.toISOString(),
    asOf: at.toISOString(),
    holdings: [
      {
        instrumentId: 7001,
        yahooSymbol: ticker,
        currency: 'USD',
        quantity,
        avgCostNative: options.cost ?? 41.5,
        assetClass: 'STK',
      },
    ],
    cash: {
      baseCurrency: 'USD',
      baseCash: 321.5,
      baseToUsd: 1,
      netCashUsd: 321.5,
      balances: [{ currency: 'USD', cashBalance: 321.5, fxRateToUsd: 1 }],
    },
    executions: options.executions ?? [],
    executionsFrom: new Date(at.getTime() - 90 * 86_400_000).toISOString(),
    accountRef: '0001',
  };
}

try {
  // 1. The migration: a nullable hour on User, and the claim's unique index.
  const [hour] = await prisma.$queryRaw<{ is_nullable: string }[]>`
    SELECT is_nullable FROM information_schema.columns
    WHERE table_name = 'User' AND column_name = 'brokerSyncHour'`;
  assert.equal(hour?.is_nullable, 'YES');
  const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
    SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'BrokerAutoSync'`;
  const claimIndex = indexes.find(
    (index) => index.indexname === 'BrokerAutoSync_userId_connector_scheduledLocalDate_key'
  );
  assert(claimIndex?.indexdef.includes('UNIQUE'), 'the daily claim index is missing');

  for (const id of [owner, other])
    await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });

  // 2. The claim: two instances racing for the same day get one run between them.
  const claims = await Promise.all(
    Array.from({ length: 4 }, () => claimAutoSync(owner, 'tiger-oauth', '2026-12-15'))
  );
  assert.equal(claims.filter((id) => id !== null).length, 1);
  const id = claims.find((claim) => claim !== null)!;
  assert(await claimAutoSync(owner, 'tiger-oauth', '2026-12-16'), 'the next day is a new claim');
  assert(await claimAutoSync(other, 'tiger-oauth', '2026-12-15'), 'each user has their own day');

  // 3. The record: outcome, status, review and cleanup, each for one user and connector.
  await finishAutoSync(id, owner, 'tiger-oauth', { result: 'needs-review', reason: 'new-link' });
  const [mine] = await prisma.brokerAutoSync.findMany({ where: { id } });
  assert.equal(mine.result, 'needs-review');
  assert(mine.finishedAt);
  await markAutoSyncReviewed(owner, 'tiger-oauth');
  assert((await prisma.brokerAutoSync.findUniqueOrThrow({ where: { id } })).reviewedAt);
  assert.equal(await prisma.brokerAutoSync.count({ where: { userId: other } }), 1);

  // A saved review ends only the reviews of runs that started at or before its read.
  const reviewRead = new Date('2026-12-17T14:00:00.000Z');
  const waiting = async (day: string, startedAt: Date) => {
    const claim = (await claimAutoSync(owner, 'ibkr-flex', day))!;
    await finishAutoSync(claim, owner, 'ibkr-flex', { result: 'needs-review', reason: 'closes' });
    await prisma.brokerAutoSync.update({ where: { id: claim }, data: { startedAt } });
    return claim;
  };
  const older = await waiting('2026-12-17', new Date(reviewRead.getTime() - 3_600_000));
  const newer = await waiting('2026-12-18', new Date(reviewRead.getTime() + 3_600_000));
  await markAutoSyncReviewed(owner, 'ibkr-flex', reviewRead);
  assert((await prisma.brokerAutoSync.findUniqueOrThrow({ where: { id: older } })).reviewedAt);
  assert.equal(
    (await prisma.brokerAutoSync.findUniqueOrThrow({ where: { id: newer } })).reviewedAt,
    null,
    'a newer run keeps its review'
  );
  await deleteAutoSyncs(owner, 'ibkr-flex');

  // 4. One routine save and one needs-review run through the real reconcile.
  await prisma.asset.create({
    data: {
      id: `${owner}-alfa`,
      symbol: ticker,
      name: `Fictional ${ticker}`,
      category: 'EQUITY',
      nativeCurrency: 'USD',
      priceProvider: 'yahoo',
      providerAssetId: ticker,
      currentPriceUsd: 50,
    },
  });
  const cash = await tigerCashPosition(owner);
  await prisma.position.create({
    data: {
      id: `${owner}-t-alfa`,
      userId: owner,
      assetId: `${owner}-alfa`,
      quantity: 10,
      avgCostUsd: 40,
      avgCostNative: 40,
      costCurrency: 'USD',
      storageType: 'BROKERAGE',
      storageLocation: 'Tiger',
      ibkrContractId: 7001,
      ibkrSyncedAt: LAST_SYNC,
    },
  });
  const held = async () => true;
  const facts = () => navTransaction((tx) => autoSyncFacts(tx, owner, 'Tiger'));
  const decide = async (read: BrokerSnapshot) => {
    const { preview, cashPositionId } = await previewBrokerSnapshot(owner, 'Tiger', read);
    assert('state' in preview && preview.state, 'expected a preview');
    const decision = classifyAutoSync(read, preview as HeldPreview, await facts());
    return { decision, preview: preview as HeldPreview, cashPositionId };
  };
  const save = async (read: BrokerSnapshot, decided: Awaited<ReturnType<typeof decide>>) =>
    applyBrokerSnapshot(
      owner,
      {
        location: 'Tiger',
        snapshot: read,
        cashPositionId: decided.cashPositionId,
        previewState: decided.preview.state,
        connectedAt: new Date(),
        accountRef: '0001',
        held,
        disconnected: 'disconnected',
        // The automatic run decides again inside the save's transaction.
        guard: async (tx) => {
          const again = classifyAutoSync(
            read,
            decided.preview,
            await autoSyncFacts(tx, owner, 'Tiger')
          );
          assert.deepEqual(again, { routine: true }, 'the second decision differs');
        },
      },
      'failed'
    );
  const runCount = () => prisma.ibkrSyncRun.count({ where: { userId: owner } });

  // No sync run at Tiger yet: the first save is the owner's review.
  const first = snapshot(10, { at: FIRST_READ, cost: 40.5 });
  const firstDecision = await decide(first);
  assert.deepEqual(firstDecision.decision, { routine: false, reason: 'new-link' });
  assert.equal(await runCount(), 0);
  const reviewed = await applyBrokerSnapshot(
    owner,
    {
      location: 'Tiger',
      snapshot: first,
      cashPositionId: firstDecision.cashPositionId,
      previewState: firstDecision.preview.state,
      connectedAt: new Date(),
      accountRef: '0001',
      held,
      disconnected: 'disconnected',
    },
    'failed'
  );
  assert.equal(reviewed.verified, true);
  // The rows read back from Postgres equal the run's stored checkpoint.
  assert.equal((await facts()).latest, 'current');

  // A quantity change with no trade behind it: nothing is saved.
  const unexplained = await decide(snapshot(12));
  assert.deepEqual(unexplained.decision, { routine: false, reason: 'unexplained-quantity' });
  assert.equal(await runCount(), 1);

  // An owner edit after the newest run stops the save. Undoing the edit restores it.
  const alfaId = `${owner}-t-alfa`;
  await prisma.position.update({ where: { id: alfaId }, data: { avgCostNative: 39 } });
  assert.deepEqual((await decide(snapshot(10))).decision, { routine: false, reason: 'edited' });
  await prisma.position.update({ where: { id: alfaId }, data: { avgCostNative: 40.5 } });
  assert.equal((await facts()).latest, 'current');

  // Shares held for others at Tiger: a quantity change on that asset needs a review.
  const bought = snapshot(12, {
    executions: [
      {
        id: 'auto-sync-buy',
        symbol: ticker,
        currency: 'USD',
        side: 'BUY',
        quantity: 2,
        date: new Date(READ.getTime() - 3_600_000).toISOString(),
      },
    ],
  });
  await prisma.position.create({
    data: {
      id: `${owner}-held`,
      userId: owner,
      assetId: `${owner}-alfa`,
      quantity: 4,
      avgCostUsd: 40,
      storageType: 'BROKERAGE',
      storageLocation: 'Tiger',
      custodyOf: 'Fictional friend',
    },
  });
  assert.deepEqual((await decide(bought)).decision, { routine: false, reason: 'custody' });
  await prisma.position.delete({ where: { id: `${owner}-held` } });
  assert.deepEqual((await decide(bought)).decision, { routine: true });

  // Same shares, new cost and cash: saved and verified.
  const routine = await decide(snapshot(10));
  assert.deepEqual(routine.decision, { routine: true });
  const saved = await save(snapshot(10), routine);
  assert.equal(saved.verified, true);
  const alfa = await prisma.position.findUniqueOrThrow({ where: { id: alfaId } });
  assert.equal(alfa.avgCostNative, 41.5);
  assert.equal(
    (await prisma.position.findUniqueOrThrow({ where: { id: cash.id } })).quantity,
    321.5
  );
  assert.equal((await facts()).latest, 'current');

  // An undone run: the next report would save it again, so it needs a review.
  await restoreIbkr(owner, saved.runId, true, 'Tiger');
  assert.equal((await facts()).latest, 'edited');

  // 5. Status and disconnect cleanup.
  const latest = await latestAutoSyncs(owner);
  assert.equal(latest['tiger-oauth']?.result, 'running');
  assert.equal(latest['ibkr-flex'], null);
  await deleteAutoSyncs(owner, 'tiger-oauth');
  assert.equal(await prisma.brokerAutoSync.count({ where: { userId: owner } }), 0);
  assert.equal(await prisma.brokerAutoSync.count({ where: { userId: other } }), 1);

  process.stdout.write(
    'Automatic sync: migration, daily claim race, record lifecycle, decision facts, routine save and needs-review verified.\n'
  );
} finally {
  await prisma.user.deleteMany({ where: { id: { in: [owner, other] } } });
  await prisma.asset.deleteMany({ where: { id: { startsWith: owner } } });
  const created = (await usdCashAssets()).filter((asset) => !cashAssetsBefore.has(asset.id));
  await prisma.asset.deleteMany({
    where: { id: { in: created.map((asset) => asset.id) }, positions: { none: {} } },
  });
  await basePrisma.$disconnect();
}
