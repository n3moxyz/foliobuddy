/**
 * Real PostgreSQL check of the Tiger sync (Phase 3 step 3): the per-broker contract index,
 * the run location column, a Tiger run next to IBKR rows, the connection guard and restore.
 * Fictional holdings only. Never production.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { prisma, basePrisma } from '../src/lib/prisma.js';
import { brokerKeyring } from '../src/services/brokers/credentialCrypto.js';
import {
  deleteTigerCredential,
  saveTigerCredential,
  tigerConnectionHeld,
} from '../src/services/brokers/credentialStore.js';
import type { BrokerSnapshot } from '../src/services/brokers/snapshot.js';
import {
  ibkrRunMatchesSavedRows,
  ibkrRuns,
  reconcileIbkr,
  restoreIbkr,
} from '../src/services/ibkrSyncService.js';
import { tigerCashPosition, tigerSyncRuns } from '../src/services/brokers/tigerSync.js';

const url = new URL(process.env.DATABASE_URL ?? '');
assert(
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.pathname.slice(1) === 'foliobuddy_nav_test',
  'Tiger sync verification requires an isolated local test database'
);

const owner = `tiger-sync-test-${randomUUID()}`;
const other = `${owner}-other`;
const CONTRACT = 7001;
const keyring = brokerKeyring({ BROKER_TOKEN_KEY: randomBytes(32).toString('base64') });
assert(keyring, 'test key rejected');
// Unique fixture tickers: the sync matches a holding by its exchange ticker.
const ticker = () => `T${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
const alfa = ticker();
const brvo = ticker();
const isDuplicate = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
const usdCashAssets = () =>
  prisma.asset.findMany({ where: { symbol: 'USD', category: 'CASH' }, select: { id: true } });
const cashAssetsBefore = new Set((await usdCashAssets()).map((asset) => asset.id));
const comparable = <T extends { updatedAt: unknown }>(rows: T[]) =>
  rows.map(
    ({ updatedAt: _t, ...row }) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([key]) => !['marketValueUsd', 'unrealizedPnL', 'unrealizedPnLPct'].includes(key)
        )
      ) as Record<string, unknown>
  );

try {
  // 1. The migration: the per-broker index replaced the per-user one, and runs have a location.
  const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
    SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Position'`;
  const names = indexes.map((index) => index.indexname);
  assert(!names.includes('Position_userId_ibkrContractId_key'), 'the old index is still there');
  const scoped = indexes.find(
    (index) => index.indexname === 'Position_userId_storageLocation_ibkrContractId_key'
  );
  assert(scoped?.indexdef.includes('UNIQUE'), 'the per-broker unique index is missing');
  const [column] = await prisma.$queryRaw<{ column_default: string; is_nullable: string }[]>`
    SELECT column_default, is_nullable FROM information_schema.columns
    WHERE table_name = 'IbkrSyncRun' AND column_name = 'storageLocation'`;
  assert.equal(column?.is_nullable, 'NO');
  assert.match(column?.column_default ?? '', /'IBKR'/);

  for (const id of [owner, other])
    await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });
  const equity = (id: string, symbol: string, currentPriceUsd: number) => ({
    id,
    symbol,
    name: `Fictional ${symbol}`,
    category: 'EQUITY',
    nativeCurrency: 'USD',
    priceProvider: 'yahoo',
    providerAssetId: symbol,
    currentPriceUsd,
  });
  await prisma.asset.createMany({
    data: [equity(`${owner}-alfa`, alfa, 50), equity(`${owner}-brvo`, brvo, 20)],
  });

  // A run saved by the previous release names no location. The default makes it an IBKR run.
  await prisma.$executeRaw`
    INSERT INTO "IbkrSyncRun" ("id", "userId", "captureHash", "kind", "source", "before", "after")
    VALUES (${`${owner}-old-run`}, ${owner}, 'old-release', 'sync', '{}', '[]', '[]')`;
  assert.equal(
    (await prisma.ibkrSyncRun.findUniqueOrThrow({ where: { id: `${owner}-old-run` } }))
      .storageLocation,
    'IBKR'
  );

  // 2. The Tiger cash record: created once, at zero.
  const cash = await tigerCashPosition(owner);
  assert.deepEqual(await tigerCashPosition(owner), cash);
  const cashRow = await prisma.position.findUniqueOrThrow({ where: { id: cash.id } });
  assert.equal(cashRow.quantity, 0);
  assert.equal(cashRow.storageLocation, 'Tiger');
  assert.equal(cashRow.storageType, 'BROKERAGE');

  const holding = (
    id: string,
    userId: string,
    assetId: string,
    storageLocation: string | null,
    extra: object = {}
  ) => ({
    id,
    userId,
    assetId,
    quantity: 10,
    avgCostUsd: 40,
    storageType: 'BROKERAGE',
    storageLocation,
    ...extra,
  });
  await prisma.position.createMany({
    data: [
      // Hand-entered Tiger holdings: no contract id yet.
      holding(`${owner}-t-alfa`, owner, `${owner}-alfa`, 'Tiger'),
      holding(`${owner}-t-brvo`, owner, `${owner}-brvo`, 'Tiger', { quantity: 5, avgCostUsd: 22 }),
      // The same instrument at IBKR, already linked to the SAME contract id.
      holding(`${owner}-i-alfa`, owner, `${owner}-alfa`, 'IBKR', {
        ibkrContractId: CONTRACT,
        ibkrSyncedAt: new Date('2026-12-01T00:00:00.000Z'),
        avgCostNative: 40,
        costCurrency: 'USD',
      }),
      holding(`${owner}-custody`, owner, `${owner}-alfa`, 'Tiger', { custodyOf: 'Friend' }),
      holding(`${other}-t-alfa`, other, `${owner}-alfa`, 'Tiger'),
    ],
  });
  const tigerIds = [`${owner}-t-alfa`, `${owner}-t-brvo`, cash.id];
  const rowsOf = (ids: 'tiger' | 'rest') =>
    prisma.position.findMany({
      where: {
        userId: { in: [owner, other] },
        id: ids === 'tiger' ? { in: tigerIds } : { notIn: tigerIds },
      },
      orderBy: { id: 'asc' },
    });
  const tigerBefore = await rowsOf('tiger');
  const restBefore = await rowsOf('rest');

  // 3. One Tiger run: preview writes nothing, apply links the Tiger rows only.
  const now = Date.now();
  const snapshot: BrokerSnapshot = {
    version: 1,
    source: 'tiger-oauth',
    storageLocation: 'Tiger',
    readStartedAt: new Date(now - 20_000).toISOString(),
    asOf: new Date(now - 5_000).toISOString(),
    holdings: [
      {
        instrumentId: CONTRACT,
        yahooSymbol: alfa,
        currency: 'USD',
        quantity: 12,
        avgCostNative: 41.5,
        assetClass: 'STK',
      },
      {
        instrumentId: CONTRACT + 1,
        yahooSymbol: brvo,
        currency: 'USD',
        quantity: 5,
        avgCostNative: 20.25,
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
    executionsFrom: new Date(now - 90 * 86_400_000).toISOString(),
    accountRef: '0001',
  };
  const run = {
    kind: 'sync' as const,
    cashPositionId: cash.id,
    snapshot,
    storageLocation: 'Tiger' as const,
  };
  const preview = await reconcileIbkr(owner, run);
  assert.equal(preview.applied, false);
  assert('state' in preview && preview.state);
  assert.deepEqual(comparable(await rowsOf('tiger')), comparable(tigerBefore));
  // A Tiger snapshot never runs as an IBKR sync, and the IBKR default never reads Tiger.
  await assert.rejects(reconcileIbkr(owner, { ...run, storageLocation: 'IBKR' }));
  await assert.rejects(reconcileIbkr(owner, { ...run, storageLocation: undefined }));

  const applied = await reconcileIbkr(owner, { ...run, expectedState: preview.state });
  assert.equal(applied.applied, true);
  assert('runId' in applied && applied.runId);
  const linked = await prisma.position.findUniqueOrThrow({ where: { id: `${owner}-t-alfa` } });
  // The same contract id now sits on an IBKR row and a Tiger row of one user.
  assert.equal(linked.ibkrContractId, CONTRACT);
  assert.equal(linked.quantity, 12);
  assert.equal(linked.avgCostNative, 41.5);
  assert.equal(linked.avgCostUsd, 40);
  const syncedCash = await prisma.position.findUniqueOrThrow({ where: { id: cash.id } });
  assert.equal(syncedCash.quantity, 321.5);
  assert.equal((syncedCash.ibkrCash as { source?: string } | null)?.source, 'tiger');
  assert.deepEqual(comparable(await rowsOf('rest')), comparable(restBefore));
  const saved = await prisma.ibkrSyncRun.findUniqueOrThrow({ where: { id: applied.runId } });
  assert.equal(saved.storageLocation, 'Tiger');
  assert.equal(await ibkrRunMatchesSavedRows(owner, applied.runId, 'Tiger'), true);
  assert.equal(await ibkrRunMatchesSavedRows(owner, applied.runId, 'IBKR'), false);
  assert.equal(await ibkrRunMatchesSavedRows(other, applied.runId, 'Tiger'), false);
  assert.deepEqual(
    (await tigerSyncRuns(owner)).map((r) => r.id),
    [applied.runId]
  );
  // The IBKR run list, which the IBKR screens read, never shows the Tiger run.
  assert(!(await ibkrRuns(owner)).some((r) => r.id === applied.runId));
  assert.equal(
    await prisma.positionCostChange.count({ where: { userId: owner, syncRunId: applied.runId } }),
    2
  );

  // The index: a second Tiger row with the same contract id is refused. A row with no
  // location is outside the index (PostgreSQL NULLs are distinct), as the migration notes.
  await assert.rejects(
    prisma.position.create({
      data: holding(`${owner}-t-dup`, owner, `${owner}-alfa`, 'Tiger', {
        ibkrContractId: CONTRACT,
      }),
    }),
    isDuplicate
  );
  await prisma.position.createMany({
    data: [`${owner}-null-1`, `${owner}-null-2`].map((id) =>
      holding(id, owner, `${owner}-alfa`, null, { ibkrContractId: CONTRACT, storageType: 'WALLET' })
    ),
  });
  await prisma.position.deleteMany({ where: { id: { startsWith: `${owner}-null-` } } });

  // 4. The connection guard: true only for the connection the snapshot came from, and a
  // disconnect waits for the transaction that holds it.
  await saveTigerCredential(
    owner,
    {
      refreshToken: 'fake-tiger-refresh-0123456789',
      account: '99990001',
      expiresAt: new Date(now + 15 * 86_400_000),
    },
    keyring
  );
  const credential = await prisma.brokerCredential.findUniqueOrThrow({
    where: { userId_connector: { userId: owner, connector: 'tiger-oauth' } },
  });
  const held = (userId: string, connectedAt: Date, accountRef: string) =>
    prisma.$transaction((tx) => tigerConnectionHeld(tx, userId, connectedAt, accountRef));
  assert.equal(await held(owner, credential.createdAt, '0001'), true);
  assert.equal(await held(owner, new Date(credential.createdAt.getTime() + 1), '0001'), false);
  assert.equal(await held(owner, credential.createdAt, '0002'), false);
  assert.equal(await held(other, credential.createdAt, '0001'), false);
  let release!: () => void;
  let disconnected = false;
  let disconnect!: Promise<unknown>;
  await prisma.$transaction(async (tx) => {
    assert.equal(await tigerConnectionHeld(tx, owner, credential.createdAt, '0001'), true);
    disconnect = deleteTigerCredential(owner, keyring, async () => true).then(() => {
      disconnected = true;
    });
    await Promise.race(
      [disconnect, new Promise<void>((resolve) => (release = resolve))].concat(
        new Promise<void>((resolve) => setTimeout(resolve, 400))
      )
    );
    // The delete is still waiting for this transaction's row lock.
    assert.equal(disconnected, false);
    release();
  });
  await disconnect;
  assert.equal(disconnected, true);
  assert.equal(await held(owner, credential.createdAt, '0001'), false);

  // 5. Restore: only through the Tiger path, and back to the exact rows from before.
  await assert.rejects(restoreIbkr(owner, applied.runId, true));
  await assert.rejects(restoreIbkr(other, applied.runId, true, 'Tiger'));
  const restorePreview = await restoreIbkr(owner, applied.runId, false, 'Tiger');
  assert.equal(restorePreview.applied, false);
  assert.equal(
    (await prisma.position.findUniqueOrThrow({ where: { id: cash.id } })).quantity,
    321.5
  );
  await restoreIbkr(owner, applied.runId, true, 'Tiger');
  assert.deepEqual(comparable(await rowsOf('tiger')), comparable(tigerBefore));
  assert.deepEqual(comparable(await rowsOf('rest')), comparable(restBefore));
  await assert.rejects(restoreIbkr(owner, applied.runId, true, 'Tiger'));

  process.stdout.write(
    'Tiger: per-broker contract index, run location default, cash record, Tiger-only writes, run lists, connection guard and restore verified.\n'
  );
} finally {
  await prisma.user.deleteMany({ where: { id: { in: [owner, other] } } });
  await prisma.asset.deleteMany({ where: { id: { startsWith: owner } } });
  // The USD cash identity, when this script was the one that created it.
  const created = (await usdCashAssets()).filter((asset) => !cashAssetsBefore.has(asset.id));
  await prisma.asset.deleteMany({
    where: { id: { in: created.map((asset) => asset.id) }, positions: { none: {} } },
  });
  await basePrisma.$disconnect();
}
