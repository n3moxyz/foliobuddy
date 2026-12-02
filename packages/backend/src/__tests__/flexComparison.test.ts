import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrokerKeyring } from '../services/brokers/credentialCrypto.js';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';
import { fictionalIbkrCapture } from './helpers/ibkr.js';

// SYNTHETIC data only: the capture helper and the Flex snapshot below are made up.

interface Run {
  id: string;
  userId: string;
  kind: string;
  source: unknown;
  createdAt: Date;
}
interface Row {
  id: string;
  userId: string;
  connector: string;
  flexAsOf: Date;
  codexRunId: string;
  codexAsOf: Date;
  result: string;
  details: unknown;
  createdAt: Date;
}

const db = vi.hoisted(() => ({ runs: [] as Run[], rows: [] as Row[], next: 0 }));
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  userIds: vi.fn(),
  failRuns: null as Error | null,
  disconnected: false,
  saveCosts: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type RunWhere = {
  userId: string;
  kind: string;
  createdAt: { gte?: Date; gt?: Date; lte?: Date };
};
const runMatches = (run: Run, { userId, kind, createdAt }: RunWhere) =>
  run.userId === userId &&
  run.kind === kind &&
  (!createdAt.gte || run.createdAt >= createdAt.gte) &&
  (!createdAt.gt || run.createdAt > createdAt.gt) &&
  (!createdAt.lte || run.createdAt <= createdAt.lte);
const newestReport = (a: Row, b: Row) =>
  b.flexAsOf.getTime() - a.flexAsOf.getTime() || b.createdAt.getTime() - a.createdAt.getTime();

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    ibkrSyncRun: {
      findMany: async ({
        where,
        orderBy,
        take,
      }: {
        where: RunWhere;
        orderBy: { createdAt: 'asc' | 'desc' };
        take: number;
      }) => {
        if (mocks.failRuns) throw mocks.failRuns;
        const sign = orderBy.createdAt === 'asc' ? 1 : -1;
        return db.runs
          .filter((run) => runMatches(run, where))
          .sort((a, b) => sign * (a.createdAt.getTime() - b.createdAt.getTime()))
          .slice(0, take);
      },
      findFirst: async ({ where }: { where: RunWhere }) =>
        db.runs.find((run) => runMatches(run, where)) ?? null,
    },
    brokerComparison: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { userId_connector_flexAsOf_codexRunId: Partial<Row> };
        create: Omit<Row, 'id' | 'createdAt'>;
        update: Partial<Row>;
      }) => {
        const key = where.userId_connector_flexAsOf_codexRunId;
        const found = db.rows.find(
          (row) =>
            row.userId === key.userId &&
            row.connector === key.connector &&
            row.flexAsOf.getTime() === key.flexAsOf!.getTime() &&
            row.codexRunId === key.codexRunId
        );
        if (found) return Object.assign(found, update);
        const row = { ...create, id: `cmp-${db.next++}`, createdAt: new Date() };
        db.rows.push(row);
        return row;
      },
      findMany: async ({
        where,
        skip = 0,
        take,
      }: {
        where: { userId: string; connector: string };
        skip?: number;
        take?: number;
      }) =>
        db.rows
          .filter((row) => row.userId === where.userId && row.connector === where.connector)
          .sort(newestReport)
          .slice(skip, take === undefined ? undefined : skip + take),
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        const before = db.rows.length;
        db.rows = db.rows.filter((row) => !where.id.in.includes(row.id));
        return { count: before - db.rows.length };
      },
    },
  },
}));
vi.mock('../lib/logger.js', () => ({ logger: mocks.logger }));
vi.mock('../services/brokers/statementCosts.js', () => ({ saveStatementCosts: mocks.saveCosts }));
vi.mock('../services/brokers/credentialStore.js', () => ({
  IBKR_FLEX: 'ibkr-flex',
  fetchStoredIbkrFlexSnapshot: mocks.fetch,
  ibkrFlexUserIds: mocks.userIds,
  // The real one locks the credential row. Here the "transaction" is the same fake client.
  whileIbkrFlexConnected: vi.fn(
    async (_userId: string, _connectedAt: Date, write: (tx: unknown) => Promise<void>) => {
      if (mocks.disconnected) return false;
      const { prisma } = await import('../lib/prisma.js');
      await write(prisma);
      return true;
    }
  ),
}));

const {
  MAX_COMPARISONS,
  checkIbkrFlex,
  listFlexComparisons,
  queueDailyFlexComparisons,
  recordFlexComparison,
} = await import('../services/brokers/flexComparison.js');
const { FlexJobQueue } = await import('../services/brokers/flexJobQueue.js');

const ALICE = 'user-alice';
const BOB = 'user-bob';
const KEYRING = {} as BrokerKeyring;
// The Flex report closes at 23:59:59 ET on 1 Dec. The Mac synced 7 and 31 hours earlier.
const FLEX_AS_OF = '2026-12-02T04:59:59.000Z';
const CLOSE_SYNC = new Date('2026-12-01T22:00:00.000Z');
const DAY_BEFORE_SYNC = new Date('2026-11-30T22:00:00.000Z');
const TOO_FAR_SYNC = new Date('2026-11-28T22:00:00.000Z');
// When the saved Flex connection was made.
const CONNECTED = new Date('2026-11-01T00:00:00.000Z');

function run(id: string, readAt: Date, userId = ALICE): Run {
  // Saved a minute after the read, like a real sync.
  const createdAt = new Date(readAt.getTime() + 60_000);
  return { id, userId, kind: 'sync', source: fictionalIbkrCapture(readAt), createdAt };
}

/** Agrees with fictionalIbkrCapture(): one holding, USD and JPY cash, no trades. */
function flexSnapshot(asOf = FLEX_AS_OF, quantity = 20): BrokerSnapshot {
  return {
    version: 1,
    source: 'ibkr-flex',
    storageLocation: 'IBKR',
    readStartedAt: asOf,
    asOf,
    holdings: [
      {
        instrumentId: 101,
        yahooSymbol: 'TEST',
        currency: 'USD',
        quantity,
        avgCostNative: 41.125,
        assetClass: 'STK',
      },
    ],
    cash: {
      baseCurrency: 'USD',
      baseCash: -200,
      baseToUsd: 1,
      netCashUsd: -200,
      balances: [
        { currency: 'USD', cashBalance: 100, fxRateToUsd: 1 },
        { currency: 'JPY', cashBalance: -45000, fxRateToUsd: 1 / 150 },
      ],
    },
    executions: [],
    executionsFrom: '2025-12-01T05:00:00.000Z',
    accountRef: '0000',
  };
}

beforeEach(() => {
  db.runs = [];
  db.rows = [];
  mocks.failRuns = null;
  mocks.disconnected = false;
  vi.clearAllMocks();
  mocks.saveCosts.mockResolvedValue('saved');
});

describe('recordFlexComparison', () => {
  it('compares with the closest Codex sync and stores the result', async () => {
    db.runs = [
      run('run-far', TOO_FAR_SYNC),
      run('run-day-before', DAY_BEFORE_SYNC),
      run('run-close', CLOSE_SYNC),
    ];
    await expect(recordFlexComparison(ALICE, flexSnapshot(), CONNECTED)).resolves.toBe('match');
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({
      userId: ALICE,
      connector: 'ibkr-flex',
      codexRunId: 'run-close',
      flexAsOf: new Date(FLEX_AS_OF),
      codexAsOf: CLOSE_SYNC,
      result: 'match',
      details: expect.objectContaining({ version: 1, result: 'match' }),
    });
  });

  it('finds the closest sync even with many later ones', async () => {
    const justBefore = new Date(Date.parse(FLEX_AS_OF) - 10 * 60_000);
    db.runs = [
      run('run-just-before', justBefore),
      ...Array.from({ length: 12 }, (_, i) =>
        run(`run-after-${i}`, new Date(Date.parse(FLEX_AS_OF) + (i + 1) * 3 * 3_600_000))
      ),
    ];
    await recordFlexComparison(ALICE, flexSnapshot(), CONNECTED);
    expect(db.rows[0].codexRunId).toBe('run-just-before');
  });

  it('skips a stored sync that no longer validates for the next closest', async () => {
    const broken = {
      ...run('run-broken', CLOSE_SYNC),
      source: { second: { capturedAt: CLOSE_SYNC.toISOString() } },
    };
    db.runs = [run('run-day-before', DAY_BEFORE_SYNC), broken];
    await expect(recordFlexComparison(ALICE, flexSnapshot(), CONNECTED)).resolves.toBe('match');
    expect(db.rows[0].codexRunId).toBe('run-day-before');
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'IBKR Flex comparison skipped an unreadable sync',
      { name: expect.any(String) }
    );
  });

  it('stores nothing when no Codex sync is within 48 hours', async () => {
    db.runs = [run('run-far', TOO_FAR_SYNC), run('run-other-user', CLOSE_SYNC, BOB)];
    await expect(recordFlexComparison(ALICE, flexSnapshot(), CONNECTED)).resolves.toBe(
      'no-recent-sync'
    );
    expect(db.rows).toEqual([]);
  });

  it('stores a difference the reads disagree on', async () => {
    db.runs = [run('run-close', CLOSE_SYNC)];
    await expect(
      recordFlexComparison(ALICE, flexSnapshot(FLEX_AS_OF, 25), CONNECTED)
    ).resolves.toBe('differs');
    expect(db.rows[0].details).toMatchObject({
      holdings: [
        expect.objectContaining({ field: 'quantity', flex: 25, codex: 20, explained: false }),
      ],
    });
  });

  it('stores nothing when the connection ended during the comparison', async () => {
    db.runs = [run('run-close', CLOSE_SYNC)];
    mocks.disconnected = true;
    await expect(recordFlexComparison(ALICE, flexSnapshot(), CONNECTED)).resolves.toBe(
      'disconnected'
    );
    expect(db.rows).toEqual([]);
    const { whileIbkrFlexConnected } = await import('../services/brokers/credentialStore.js');
    expect(whileIbkrFlexConnected).toHaveBeenCalledWith(ALICE, CONNECTED, expect.any(Function));
  });

  it('replaces a repeated comparison and keeps only the newest reports', async () => {
    db.runs = [run('run-close', CLOSE_SYNC)];
    db.rows = Array.from({ length: MAX_COMPARISONS }, (_, i) => ({
      id: `old-${i}`,
      userId: ALICE,
      connector: 'ibkr-flex',
      flexAsOf: new Date(Date.parse('2026-10-01T04:59:59.000Z') + i * 86_400_000),
      codexRunId: `run-old-${i}`,
      codexAsOf: new Date('2026-10-01T00:00:00.000Z'),
      result: 'match',
      details: {},
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
    }));
    db.rows.push({ ...db.rows[0], id: 'bob-row', userId: BOB });
    await recordFlexComparison(ALICE, flexSnapshot(), CONNECTED);
    await recordFlexComparison(ALICE, flexSnapshot(), CONNECTED);
    const alice = db.rows.filter((row) => row.userId === ALICE);
    expect(alice).toHaveLength(MAX_COMPARISONS);
    expect(alice.some((row) => row.id === 'old-0')).toBe(false);
    expect(alice.filter((row) => row.codexRunId === 'run-close')).toHaveLength(1);
    expect(db.rows.some((row) => row.id === 'bob-row')).toBe(true);
  });
});

describe('checkIbkrFlex', () => {
  it('compares only after a successful fetch', async () => {
    db.runs = [run('run-close', CLOSE_SYNC)];
    mocks.fetch.mockResolvedValueOnce({ result: 'token-expired' });
    await checkIbkrFlex(ALICE, KEYRING);
    mocks.fetch.mockResolvedValueOnce(null);
    await checkIbkrFlex(ALICE, KEYRING);
    expect(db.rows).toEqual([]);
    mocks.fetch.mockResolvedValueOnce({
      result: 'ok',
      snapshot: flexSnapshot(),
      connectedAt: CONNECTED,
    });
    expect(mocks.saveCosts).not.toHaveBeenCalled();
    await checkIbkrFlex(ALICE, KEYRING);
    expect(mocks.fetch).toHaveBeenLastCalledWith(ALICE, KEYRING);
    expect(mocks.saveCosts).toHaveBeenCalledWith(ALICE, flexSnapshot(), CONNECTED);
    expect(db.rows).toHaveLength(1);
    expect(mocks.logger.info).toHaveBeenCalledWith('IBKR Flex statement costs', {
      result: 'saved',
    });
    expect(mocks.logger.info).toHaveBeenCalledWith('IBKR Flex comparison', { result: 'match' });
  });

  it('still compares when saving statement costs fails, and logs only the error class', async () => {
    db.runs = [run('run-close', CLOSE_SYNC)];
    mocks.saveCosts.mockRejectedValueOnce(new TypeError('SYNA 10 shares at 50'));
    mocks.fetch.mockResolvedValueOnce({
      result: 'ok',
      snapshot: flexSnapshot(),
      connectedAt: CONNECTED,
    });
    await expect(checkIbkrFlex(ALICE, KEYRING)).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledWith('IBKR Flex statement costs failed', {
      name: 'TypeError',
    });
    expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toMatch(/SYNA|50/);
    expect(db.rows).toHaveLength(1);
  });

  it('logs only the error class when a comparison fails, and never throws', async () => {
    mocks.failRuns = new Error('TEST 20 shares at 41.125');
    mocks.fetch.mockResolvedValueOnce({
      result: 'ok',
      snapshot: flexSnapshot(),
      connectedAt: CONNECTED,
    });
    await expect(checkIbkrFlex(ALICE, KEYRING)).resolves.toBeUndefined();
    expect(mocks.logger.error).toHaveBeenCalledWith('IBKR Flex comparison failed', {
      name: 'Error',
    });
    expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toMatch(/TEST|41\.125/);
  });
});

describe('queueDailyFlexComparisons', () => {
  it('queues a check only for users with a recent Codex sync', async () => {
    const now = CLOSE_SYNC.getTime() + 14 * 3_600_000;
    db.runs = [run('run-close', CLOSE_SYNC), run('bob-old', TOO_FAR_SYNC, BOB)];
    mocks.userIds.mockResolvedValue([ALICE, BOB]);
    mocks.fetch.mockResolvedValue({
      result: 'ok',
      snapshot: flexSnapshot(),
      connectedAt: CONNECTED,
    });
    const queue = new FlexJobQueue();
    await expect(queueDailyFlexComparisons(KEYRING, queue, now)).resolves.toBe(1);
    expect(queue.has(ALICE)).toBe(true);
    expect(queue.has(BOB)).toBe(false);
    await queue.idle();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(db.rows).toHaveLength(1);
  });

  it('waits for room when the queue is full, so no user loses the day', async () => {
    const now = CLOSE_SYNC.getTime() + 14 * 3_600_000;
    db.runs = [run('run-close', CLOSE_SYNC), run('bob-close', CLOSE_SYNC, BOB)];
    mocks.userIds.mockResolvedValue([ALICE, BOB]);
    mocks.fetch.mockResolvedValue({
      result: 'ok',
      snapshot: flexSnapshot(),
      connectedAt: CONNECTED,
    });
    const queue = new FlexJobQueue(1);
    await expect(queueDailyFlexComparisons(KEYRING, queue, now)).resolves.toBe(2);
    await queue.idle();
    expect(mocks.fetch.mock.calls.map(([userId]) => userId)).toEqual([ALICE, BOB]);
  });

  it('does nothing when broker connections are off', async () => {
    await expect(queueDailyFlexComparisons(null)).resolves.toBe(0);
    expect(mocks.userIds).not.toHaveBeenCalled();
  });
});

describe('listFlexComparisons', () => {
  it("lists the user's comparisons, newest report first", async () => {
    db.runs = [run('run-day-before', DAY_BEFORE_SYNC), run('run-close', CLOSE_SYNC)];
    await recordFlexComparison(ALICE, flexSnapshot('2026-12-01T04:59:59.000Z'), CONNECTED);
    await recordFlexComparison(ALICE, flexSnapshot(), CONNECTED);
    const list = await listFlexComparisons(ALICE);
    expect(list.map((c) => [c.flexAsOf, c.codexAsOf, c.result])).toEqual([
      [FLEX_AS_OF, CLOSE_SYNC.toISOString(), 'match'],
      ['2026-12-01T04:59:59.000Z', DAY_BEFORE_SYNC.toISOString(), 'match'],
    ]);
    expect(list[0].details).toMatchObject({ version: 1, compared: { holdings: 1 } });
    await expect(listFlexComparisons(BOB)).resolves.toEqual([]);
  });
});
