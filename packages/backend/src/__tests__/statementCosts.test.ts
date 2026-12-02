import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';
import type { StatementCost } from '../services/brokers/statementCosts.js';

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ rows: [] as Row[], connected: true }));

// A fake of the one table, enough for the queries statementCosts.ts makes.
const table = vi.hoisted(() => {
  const time = (value: Date) => value.getTime();
  const compare: Record<string, (a: number, b: number) => boolean> = {
    gt: (a, b) => a > b,
    gte: (a, b) => a >= b,
    lt: (a, b) => a < b,
    lte: (a, b) => a <= b,
  };
  const matches = (where: Row) => (row: Row) =>
    Object.entries(where).every(([key, condition]) =>
      condition instanceof Date
        ? time(row[key]) === time(condition)
        : condition && typeof condition === 'object'
          ? Object.entries(condition).every(([op, bound]) =>
              compare[op](time(row[key]), time(bound as Date))
            )
          : row[key] === condition
    );
  const newestFirst = (rows: Row[]) => [...rows].sort((a, b) => time(b.asOf) - time(a.asOf));
  return {
    findFirst: vi.fn(async ({ where, orderBy }: any) => {
      const rows = store.rows.filter(matches(where));
      return (orderBy ? newestFirst(rows) : rows)[0] ?? null;
    }),
    findMany: vi.fn(async ({ where, distinct, orderBy, take }: any) => {
      let rows = store.rows.filter(matches(where));
      if (orderBy) rows = newestFirst(rows);
      if (distinct)
        rows = rows.filter(
          (row, i) => rows.findIndex((other) => time(other.asOf) === time(row.asOf)) === i
        );
      return rows.slice(0, take ?? rows.length);
    }),
    deleteMany: vi.fn(async ({ where }: any) => {
      const before = store.rows.length;
      store.rows = store.rows.filter((row) => !matches(where)(row));
      return { count: before - store.rows.length };
    }),
    createMany: vi.fn(async ({ data }: any) => {
      store.rows.push(...structuredClone(data));
      return { count: data.length };
    }),
  };
});
vi.mock('../lib/prisma.js', () => ({ prisma: { brokerStatementCost: table } }));
vi.mock('../services/brokers/credentialStore.js', () => ({
  IBKR_FLEX: 'ibkr-flex',
  whileIbkrFlexConnected: vi.fn(
    async (_user: string, _at: Date, write: (tx: unknown) => unknown) => {
      if (!store.connected) return false;
      await write({ brokerStatementCost: table });
      return true;
    }
  ),
}));

const { applicableStatementCost, deleteStatementCosts, saveStatementCosts, statementCostsFor } =
  await import('../services/brokers/statementCosts.js');

const HOUR = 3_600_000;
const READ = Date.parse('2026-12-03T22:00:00.000Z');
const at = (hoursBeforeRead: number) => new Date(READ - hoursBeforeRead * HOUR).toISOString();

function holding(overrides: Partial<BrokerSnapshot['holdings'][number]> = {}) {
  return {
    instrumentId: 7,
    yahooSymbol: 'SYNO.OL',
    currency: 'NOK',
    quantity: 1000,
    avgCostNative: 8.5,
    assetClass: 'STK' as const,
    ...overrides,
  };
}

function snapshot(overrides: Partial<BrokerSnapshot> = {}): BrokerSnapshot {
  return {
    version: 1,
    source: 'ibkr-codex',
    storageLocation: 'IBKR',
    readStartedAt: at(0),
    asOf: at(0),
    holdings: [holding()],
    cash: { baseCurrency: 'USD', baseCash: 0, baseToUsd: 1, netCashUsd: 0, balances: [] },
    executions: [],
    ...overrides,
  };
}

function cost(overrides: Partial<StatementCost> = {}): StatementCost {
  return {
    instrumentId: 7,
    currency: 'NOK',
    quantity: 1000,
    avgCostNative: 8.2,
    asOf: new Date(at(20)),
    ...overrides,
  };
}

const trade = (symbol: string, currency: string, hoursBeforeRead: number) => ({
  id: `${symbol}-${hoursBeforeRead}`,
  symbol,
  currency,
  side: 'BUY' as const,
  quantity: 1,
  date: at(hoursBeforeRead),
});

describe('applicableStatementCost', () => {
  it('applies while the holding has not traded since the statement', () => {
    expect(applicableStatementCost(cost(), holding(), snapshot())).toEqual(cost());
    expect(
      applicableStatementCost(cost({ quantity: 1000.0000001 }), holding(), snapshot())
    ).toEqual(cost({ quantity: 1000.0000001 }));
  });

  it.each([
    ['no statement', undefined],
    ['another currency', cost({ currency: 'USD' })],
    ['another quantity', cost({ quantity: 999 })],
    ['a close after the read', cost({ asOf: new Date(READ + HOUR) })],
  ])('keeps the live average with %s', (_label, statement) => {
    expect(applicableStatementCost(statement, holding(), snapshot())).toBeNull();
  });

  it('keeps the live average when the trade list does not reach the close', () => {
    const late = snapshot({ executionsFrom: at(10) });
    expect(applicableStatementCost(cost(), holding(), late)).toBeNull();
    // Without a start, the live read covers 89 days.
    const old = cost({ asOf: new Date(READ - 90 * 24 * HOUR) });
    expect(applicableStatementCost(old, holding(), snapshot())).toBeNull();
  });

  it('counts a trade in the last 5 hours before the close as after it', () => {
    const tokyo = holding({ instrumentId: 8, yahooSymbol: '7203.T', currency: 'JPY' });
    const close = cost({ instrumentId: 8, currency: 'JPY', asOf: new Date(at(20)) });
    const lateFill = snapshot({ executions: [trade('7203', 'JPY', 23)] });
    expect(applicableStatementCost(close, tokyo, lateFill)).toBeNull();
    const earlierFill = snapshot({ executions: [trade('7203', 'JPY', 26)] });
    expect(applicableStatementCost(close, tokyo, earlierFill)).toEqual(close);
  });

  it('ignores trades in other stocks or currencies', () => {
    const others = snapshot({ executions: [trade('OTHR', 'NOK', 2), trade('SYNO', 'USD', 2)] });
    expect(applicableStatementCost(cost(), holding(), others)).toEqual(cost());
    const same = snapshot({ executions: [trade('SYNO', 'NOK', 2)] });
    expect(applicableStatementCost(cost(), holding(), same)).toBeNull();
  });
});

describe('saveStatementCosts', () => {
  const flex = (asOf: string, holdings = [holding()]) =>
    snapshot({ source: 'ibkr-flex', readStartedAt: asOf, asOf, holdings });
  const other = {
    userId: 'user-b',
    connector: 'ibkr-flex',
    instrumentId: 7,
    asOf: new Date(at(1)),
    savedAt: new Date(at(0)),
  };
  const closes = (user = 'user-a') =>
    store.rows.filter((row) => row.userId === user).map((row) => row.asOf.toISOString());

  beforeEach(() => {
    store.rows = [structuredClone(other)];
    store.connected = true;
  });

  it("adds the report's costs and leaves other users' alone", async () => {
    expect(await saveStatementCosts('user-a', flex(at(20)), new Date())).toBe('saved');
    expect(store.rows).toEqual([
      other,
      {
        userId: 'user-a',
        connector: 'ibkr-flex',
        instrumentId: 7,
        currency: 'NOK',
        quantity: 1000,
        avgCostNative: 8.5,
        asOf: new Date(at(20)),
        savedAt: expect.any(Date),
      },
    ]);
  });

  it('keeps a saved report for the same or a later close', async () => {
    await saveStatementCosts('user-a', flex(at(20)), new Date());
    const first = structuredClone(store.rows);
    const changed = [holding({ avgCostNative: 1 })];
    expect(await saveStatementCosts('user-a', flex(at(20), changed), new Date())).toBe('kept');
    expect(await saveStatementCosts('user-a', flex(at(44), changed), new Date())).toBe('kept');
    expect(store.rows).toEqual(first);
  });

  it('keeps the newest three reports', async () => {
    for (const hours of [92, 68, 44, 20])
      await saveStatementCosts('user-a', flex(at(hours)), new Date());
    expect(closes()).toEqual([at(68), at(44), at(20)]);
    expect(closes('user-b')).toEqual([other.asOf.toISOString()]);
  });

  it('clears the costs when the report holds nothing', async () => {
    await saveStatementCosts('user-a', flex(at(44)), new Date());
    expect(await saveStatementCosts('user-a', flex(at(20), []), new Date())).toBe('saved');
    expect(store.rows).toEqual([other]);
  });

  it('saves nothing after the connection ended', async () => {
    store.connected = false;
    expect(await saveStatementCosts('user-a', flex(at(20)), new Date())).toBe('disconnected');
    expect(store.rows).toEqual([other]);
  });

  it("deletes only the user's costs", async () => {
    await saveStatementCosts('user-a', flex(at(20)), new Date());
    await deleteStatementCosts('user-a');
    expect(store.rows).toEqual([other]);
  });
});

describe('statementCostsFor', () => {
  const row = (instrumentId: number, close: number, saved: number) => ({
    userId: 'user-a',
    connector: 'ibkr-flex',
    instrumentId,
    currency: 'NOK',
    quantity: 1000,
    avgCostNative: 8.5,
    asOf: new Date(at(close)),
    savedAt: new Date(at(saved)),
  });
  const read = async (capturedFrom: number) => [
    ...(
      await statementCostsFor(
        { brokerStatementCost: table } as never,
        'user-a',
        new Date(at(capturedFrom))
      )
    ).keys(),
  ];

  it('reads the newest report saved before the capture started', async () => {
    store.rows = [row(1, 44, 40), row(2, 44, 40), row(3, 20, 10)];
    expect(await read(50)).toEqual([]);
    expect(await read(30)).toEqual([1, 2]);
    expect(await read(10)).toEqual([3]);
  });
});
