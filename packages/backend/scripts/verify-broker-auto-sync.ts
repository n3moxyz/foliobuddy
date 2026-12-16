/**
 * Real PostgreSQL check of the daily automatic broker sync: the migration, the daily claim
 * (the unique index closes the race between two instances), the record lifecycle, and one
 * routine save and one needs-review run through the real reconcile. Fictional holdings
 * only. Never production. CI runs it after `prisma migrate deploy`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma, basePrisma } from '../src/lib/prisma.js';
import { classifyAutoSync } from '../src/services/brokers/autoSyncPolicy.js';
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
const READ = new Date('2026-12-15T03:00:00.000Z');
const usdCashAssets = () =>
  prisma.asset.findMany({ where: { symbol: 'USD', category: 'CASH' }, select: { id: true } });
const cashAssetsBefore = new Set((await usdCashAssets()).map((asset) => asset.id));

function snapshot(quantity: number): BrokerSnapshot {
  return {
    version: 1,
    source: 'tiger-oauth',
    storageLocation: 'Tiger',
    readStartedAt: READ.toISOString(),
    asOf: READ.toISOString(),
    holdings: [
      {
        instrumentId: 7001,
        yahooSymbol: ticker,
        currency: 'USD',
        quantity,
        avgCostNative: 41.5,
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
    executions: [],
    executionsFrom: new Date(READ.getTime() - 90 * 86_400_000).toISOString(),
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
  const decide = async (read: BrokerSnapshot) => {
    const { preview, cashPositionId } = await previewBrokerSnapshot(owner, 'Tiger', read);
    assert('state' in preview && preview.state, 'expected a preview');
    return { decision: classifyAutoSync(read, preview as HeldPreview), preview, cashPositionId };
  };

  // A quantity change with no trade behind it: nothing is saved.
  const unexplained = await decide(snapshot(12));
  assert.deepEqual(unexplained.decision, { routine: false, reason: 'unexplained-quantity' });
  assert.equal(await prisma.ibkrSyncRun.count({ where: { userId: owner } }), 0);

  // Same shares, new cost and cash: saved and verified.
  const routine = await decide(snapshot(10));
  assert.deepEqual(routine.decision, { routine: true });
  const saved = await applyBrokerSnapshot(
    owner,
    {
      location: 'Tiger',
      snapshot: snapshot(10),
      cashPositionId: routine.cashPositionId,
      previewState: (routine.preview as HeldPreview).state,
      connectedAt: new Date(),
      accountRef: '0001',
      held,
      disconnected: 'disconnected',
    },
    'failed'
  );
  assert.equal(saved.verified, true);
  const alfa = await prisma.position.findUniqueOrThrow({ where: { id: `${owner}-t-alfa` } });
  assert.equal(alfa.avgCostNative, 41.5);
  assert.equal(
    (await prisma.position.findUniqueOrThrow({ where: { id: cash.id } })).quantity,
    321.5
  );

  // 5. Status and disconnect cleanup.
  const latest = await latestAutoSyncs(owner);
  assert.equal(latest['tiger-oauth']?.result, 'running');
  assert.equal(latest['ibkr-flex'], null);
  await deleteAutoSyncs(owner, 'tiger-oauth');
  assert.equal(await prisma.brokerAutoSync.count({ where: { userId: owner } }), 0);
  assert.equal(await prisma.brokerAutoSync.count({ where: { userId: other } }), 1);

  process.stdout.write(
    'Automatic sync: migration, daily claim race, record lifecycle, routine save and needs-review verified.\n'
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
