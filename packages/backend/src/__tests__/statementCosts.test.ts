import { readFileSync } from 'node:fs';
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

// The cases the Mac check (scripts/ibkr-sync-helper/audit.mjs) runs too.
type Trade = { symbol: string; currency: string; hoursBefore: number };
type RuleHolding = {
  instrumentId: number;
  contract: string;
  yahooSymbol: string;
  currency: string;
  quantity: number;
  averagePrice: number;
};
type RuleStatement = {
  currency: string;
  quantity: number;
  avgCostNative: number;
  closeHoursBefore: number;
};
type Rule = {
  name: string;
  holding?: Partial<RuleHolding>;
  statement?: Partial<RuleStatement>;
  executionsFromHoursBefore?: number;
  trades?: Trade[];
  applies: boolean;
};
const rules: {
  firstRead: string;
  holding: RuleHolding;
  statement: RuleStatement;
  cases: Rule[];
} = JSON.parse(
  readFileSync(
    new URL('../../../../scripts/ibkr-sync-helper/statement-rule-cases.json', import.meta.url),
    'utf8'
  )
);

describe('applicableStatementCost', () => {
  const read = Date.parse(rules.firstRead);
  const hoursBefore = (hours: number) => new Date(read - hours * HOUR).toISOString();

  it.each(rules.cases)('$name', (rule) => {
    const h = { ...rules.holding, ...rule.holding };
    const s = { ...rules.statement, ...rule.statement };
    const statement: StatementCost = {
      instrumentId: h.instrumentId,
      currency: s.currency,
      quantity: s.quantity,
      avgCostNative: s.avgCostNative,
      asOf: new Date(hoursBefore(s.closeHoursBefore)),
    };
    const live = snapshot({
      readStartedAt: hoursBefore(0),
      asOf: new Date(read + 60_000).toISOString(),
      ...(rule.executionsFromHoursBefore !== undefined && {
        executionsFrom: hoursBefore(rule.executionsFromHoursBefore),
      }),
      executions: (rule.trades ?? []).map((t, i) => ({
        id: `trade-${i}`,
        symbol: t.symbol,
        currency: t.currency,
        side: 'BUY' as const,
        quantity: 1,
        date: hoursBefore(t.hoursBefore),
      })),
    });
    const position = holding({
      instrumentId: h.instrumentId,
      yahooSymbol: h.yahooSymbol,
      currency: h.currency,
      quantity: h.quantity,
      avgCostNative: h.averagePrice,
    });
    expect(applicableStatementCost(statement, position, live)).toEqual(
      rule.applies ? statement : null
    );
  });

  it('keeps the live average without a statement', () => {
    expect(applicableStatementCost(undefined, holding(), snapshot())).toBeNull();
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
  const row = (instrumentId: number, close: number) => ({
    userId: 'user-a',
    connector: 'ibkr-flex',
    instrumentId,
    currency: 'NOK',
    quantity: 1000,
    avgCostNative: 8.5,
    asOf: new Date(at(close)),
  });
  const read = async (report?: Date | null) => {
    const result = await statementCostsFor(
      { brokerStatementCost: table } as never,
      'user-a',
      report
    );
    return { report: result.report?.toISOString() ?? null, ids: [...result.costs.keys()] };
  };

  beforeEach(() => {
    store.rows = [row(1, 44), row(2, 44), row(3, 20), { ...row(4, 2), userId: 'user-b' }];
  });

  it("reads the user's newest report for a preview", async () => {
    expect(await read()).toEqual({ report: at(20), ids: [3] });
    store.rows = [];
    expect(await read()).toEqual({ report: null, ids: [] });
  });

  it('reads exactly the pinned report for an apply', async () => {
    expect(await read(new Date(at(44)))).toEqual({ report: at(44), ids: [1, 2] });
    expect(await read(null)).toEqual({ report: null, ids: [] });
    // A pruned report yields no costs, so the apply differs from its preview and stops.
    expect(await read(new Date(at(68)))).toEqual({ report: at(68), ids: [] });
  });
});
