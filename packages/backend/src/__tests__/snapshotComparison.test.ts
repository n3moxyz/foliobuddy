import { describe, expect, it } from 'vitest';
import { parseBrokerSnapshot, type BrokerSnapshot } from '../services/brokers/snapshot.js';
import {
  MAX_LISTED_DIFFERENCES,
  compareFlexWithCodex,
} from '../services/brokers/snapshotComparison.js';

// SYNTHETIC values only. Tickers, quantities and ids are made up: this repo is public.
// Codex reads at 06:00 SGT on 2 Dec. The Flex report closes at 23:59:59 ET on 1 Dec,
// which is 7 hours later. Trades only Flex lists, after the Codex read, explain what changed.
const CODEX_AS_OF = '2026-12-01T22:00:00.000Z';
const FLEX_AS_OF = '2026-12-02T04:59:59.000Z';
const IN_GAP = '2026-12-02T01:30:00.000Z';
const BEFORE_BOTH = '2026-11-20T15:00:00.000Z';

type Overrides = Partial<Omit<BrokerSnapshot, 'cash'>> & {
  balances?: BrokerSnapshot['cash']['balances'];
};

function snapshot(source: 'ibkr-flex' | 'ibkr-codex', overrides: Overrides = {}): BrokerSnapshot {
  const { balances, ...rest } = overrides;
  const asOf = source === 'ibkr-flex' ? FLEX_AS_OF : CODEX_AS_OF;
  return parseBrokerSnapshot({
    version: 1,
    source,
    storageLocation: 'IBKR',
    readStartedAt: asOf,
    asOf,
    holdings: [holding(101, 'SYNA', 'USD', 10, 50), holding(202, '9999.T', 'JPY', 100, 1500)],
    cash: {
      baseCurrency: 'USD',
      baseCash: 1000,
      baseToUsd: 1,
      netCashUsd: 1000,
      balances: balances ?? [
        { currency: 'USD', cashBalance: 900, fxRateToUsd: 1 },
        { currency: 'JPY', cashBalance: 15000, fxRateToUsd: 0.0066 },
      ],
    },
    executions: [execution('T1', 'SYNA', 'BUY', 10, BEFORE_BOTH)],
    executionsFrom: '2025-12-01T05:00:00.000Z',
    ...rest,
  });
}

function holding(id: number, yahooSymbol: string, currency: string, quantity: number, avg: number) {
  return {
    instrumentId: id,
    yahooSymbol,
    currency,
    quantity,
    avgCostNative: avg,
    assetClass: 'STK' as const,
  };
}

function execution(
  id: string,
  symbol: string,
  side: 'BUY' | 'SELL',
  quantity: number,
  date: string,
  currency = 'USD'
) {
  return { id, symbol, currency, side, quantity, date };
}

const baseHoldings = () => snapshot('ibkr-flex').holdings;
const baseExecutions = () => snapshot('ibkr-flex').executions;

describe('compareFlexWithCodex', () => {
  it('reports a match when both reads agree', () => {
    const result = compareFlexWithCodex(snapshot('ibkr-flex'), snapshot('ibkr-codex'));
    expect(result).toMatchObject({
      version: 1,
      result: 'match',
      flexAsOf: FLEX_AS_OF,
      codexAsOf: CODEX_AS_OF,
      tradesBetween: 0,
      compared: { holdings: 2, currencies: 2, executions: 1 },
      counts: { holdings: 0, cash: 0, executions: 0, unexplained: 0 },
    });
  });

  it('explains a holding and its cash that trades between the reads changed', () => {
    const flex = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNA', 'USD', 15, 52), baseHoldings()[1]],
      executions: [...baseExecutions(), execution('T2', 'SYNA', 'BUY', 5, IN_GAP)],
      balances: [
        { currency: 'USD', cashBalance: 620, fxRateToUsd: 1 },
        { currency: 'JPY', cashBalance: 15000, fxRateToUsd: 0.0066 },
      ],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('explained');
    expect(result.tradesBetween).toBe(1);
    expect(result.holdings).toEqual([
      expect.objectContaining({
        field: 'quantity',
        flex: 15,
        codex: 10,
        tradesBetween: 5,
        explained: true,
      }),
      expect.objectContaining({ field: 'avgCost', flex: 52, codex: 50, explained: true }),
    ]);
    expect(result.cash).toEqual([{ currency: 'USD', flex: 620, codex: 900, explained: true }]);
  });

  it('flags a quantity difference that no trade explains', () => {
    const flex = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNA', 'USD', 12, 50), baseHoldings()[1]],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.holdings).toEqual([
      expect.objectContaining({
        field: 'quantity',
        flex: 12,
        codex: 10,
        tradesBetween: 0,
        explained: false,
      }),
    ]);
  });

  it('flags trades that should have changed a holding that stayed the same', () => {
    const flex = snapshot('ibkr-flex', {
      executions: [...baseExecutions(), execution('T2', 'SYNA', 'SELL', 4, IN_GAP)],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.holdings).toEqual([
      expect.objectContaining({
        field: 'quantity',
        flex: 10,
        codex: 10,
        tradesBetween: -4,
        explained: false,
      }),
    ]);
  });

  it('explains a holding opened between the reads, and flags one with no trade', () => {
    const flex = snapshot('ibkr-flex', {
      holdings: [
        ...baseHoldings(),
        holding(303, 'SYNB', 'USD', 3, 20),
        holding(404, 'SYNC', 'USD', 1, 9),
      ],
      executions: [...baseExecutions(), execution('T2', 'SYNB', 'BUY', 3, IN_GAP)],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.holdings).toEqual([
      expect.objectContaining({ instrumentId: 303, flex: 3, codex: null, explained: true }),
      expect.objectContaining({ instrumentId: 404, flex: 1, codex: null, explained: false }),
    ]);
  });

  it('matches a venue-suffixed holding with trades in its bare code', () => {
    const flex = snapshot('ibkr-flex', {
      holdings: [baseHoldings()[0], holding(202, '9999.T', 'JPY', 200, 1500)],
      executions: [...baseExecutions(), execution('T2', '9999', 'BUY', 100, IN_GAP, 'JPY')],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.holdings).toEqual([
      expect.objectContaining({ symbol: '9999.T', tradesBetween: 100, explained: true }),
    ]);
  });

  it('replays Codex trades when the Codex read is the later one', () => {
    const codex = snapshot('ibkr-codex', {
      readStartedAt: '2026-12-02T10:00:00.000Z',
      asOf: '2026-12-02T10:00:00.000Z',
      holdings: [holding(101, 'SYNA', 'USD', 7, 50), baseHoldings()[1]],
      executions: [
        ...baseExecutions(),
        execution('C9', 'SYNA', 'SELL', 3, '2026-12-02T08:00:00.000Z'),
      ],
    });
    const result = compareFlexWithCodex(snapshot('ibkr-flex'), codex);
    expect(result.holdings).toEqual([
      expect.objectContaining({
        field: 'quantity',
        flex: 10,
        codex: 7,
        tradesBetween: 3,
        explained: true,
      }),
    ]);
    expect(result.counts.executions).toBe(0);
  });

  it('explains a Tokyo fill that IBKR dates on the day after the Flex report', () => {
    // 09:30 JST on 2 Dec is 19:30 ET on 1 Dec, before the Flex close. Flex leaves it for
    // the next report. A Codex read at 11:00 JST already holds it.
    const codex = snapshot('ibkr-codex', {
      readStartedAt: '2026-12-02T02:00:00.000Z',
      asOf: '2026-12-02T02:00:00.000Z',
      holdings: [baseHoldings()[0], holding(202, '9999.T', 'JPY', 200, 1500)],
      executions: [
        ...baseExecutions(),
        execution('C7', '9999', 'BUY', 100, '2026-12-02T00:30:00.000Z', 'JPY'),
      ],
    });
    const result = compareFlexWithCodex(snapshot('ibkr-flex'), codex);
    expect(result.result).toBe('explained');
    expect(result.tradesBetween).toBe(1);
    expect(result.holdings).toEqual([
      expect.objectContaining({ symbol: '9999.T', tradesBetween: -100, explained: true }),
    ]);
  });

  it('flags trades in a stock that neither read holds', () => {
    const flex = snapshot('ibkr-flex', {
      executions: [...baseExecutions(), execution('T4', 'SYNZ', 'BUY', 10, IN_GAP)],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.holdings).toEqual([
      {
        instrumentId: null,
        symbol: 'SYNZ',
        currency: 'USD',
        field: 'trades',
        flex: null,
        codex: null,
        tradesBetween: 10,
        explained: false,
      },
    ]);
    // A round trip between the reads leaves nothing to hold.
    const roundTrip = snapshot('ibkr-flex', {
      executions: [
        ...baseExecutions(),
        execution('T4', 'SYNZ', 'BUY', 10, IN_GAP),
        execution('T5', 'SYNZ', 'SELL', 10, '2026-12-02T02:00:00.000Z'),
      ],
    });
    expect(compareFlexWithCodex(roundTrip, snapshot('ibkr-codex')).result).toBe('match');
  });

  it('pairs a fill whose two copies fall on either side of the coverage edge', () => {
    // The shared window ends 2 minutes before the Codex read at 22:00Z.
    const flex = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNA', 'USD', 11, 50), baseHoldings()[1]],
      executions: [
        ...baseExecutions(),
        execution('T6', 'SYNA', 'BUY', 1, '2026-12-01T21:57:30.000Z'),
      ],
    });
    const codex = snapshot('ibkr-codex', {
      holdings: [holding(101, 'SYNA', 'USD', 11, 50), baseHoldings()[1]],
      executions: [
        ...baseExecutions(),
        execution('C6', 'SYNA', 'BUY', 1, '2026-12-01T21:58:10.000Z'),
      ],
    });
    expect(compareFlexWithCodex(flex, codex).result).toBe('match');
  });

  it('accepts average costs within 0.1% and lists a wider gap as explained', () => {
    const near = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNA', 'USD', 10, 50.04), baseHoldings()[1]],
    });
    expect(compareFlexWithCodex(near, snapshot('ibkr-codex')).result).toBe('match');
    // A capital repayment lowers the statement cost only. FolioBuddy uses the statement.
    const far = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNA', 'USD', 10, 48), baseHoldings()[1]],
    });
    const result = compareFlexWithCodex(far, snapshot('ibkr-codex'));
    expect(result.holdings).toEqual([
      expect.objectContaining({ field: 'avgCost', flex: 48, codex: 50, explained: true }),
    ]);
    expect(result).toMatchObject({ result: 'explained', counts: { unexplained: 0 } });
  });

  it('flags a contract whose ticker or currency differs between the reads', () => {
    const flex = snapshot('ibkr-flex', {
      holdings: [holding(101, 'SYNX', 'USD', 10, 50), baseHoldings()[1]],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.holdings).toEqual([
      expect.objectContaining({
        field: 'identity',
        flex: 'SYNX USD',
        codex: 'SYNA USD',
        explained: false,
      }),
    ]);
  });

  it('ignores rounding and zero balances one read leaves out, and flags real cash gaps', () => {
    const rounding = snapshot('ibkr-flex', {
      balances: [
        { currency: 'USD', cashBalance: 900.004, fxRateToUsd: 1 },
        { currency: 'JPY', cashBalance: 15000, fxRateToUsd: 0.0066 },
        { currency: 'SGD', cashBalance: 0, fxRateToUsd: 0.77 },
      ],
    });
    expect(compareFlexWithCodex(rounding, snapshot('ibkr-codex')).result).toBe('match');
    const missing = snapshot('ibkr-flex', {
      balances: [{ currency: 'USD', cashBalance: 900, fxRateToUsd: 1 }],
    });
    expect(compareFlexWithCodex(missing, snapshot('ibkr-codex')).cash).toEqual([
      { currency: 'JPY', flex: null, codex: 15000, explained: false },
    ]);
  });

  it('matches executions by fill when the two APIs number them differently', () => {
    const flex = snapshot('ibkr-flex', {
      executions: [execution('900001', 'SYNA', 'BUY', 10, '2026-11-20T15:00:30.000Z')],
    });
    const codex = snapshot('ibkr-codex', {
      executions: [execution('0000e0d5.01', 'SYNA', 'BUY', 10, BEFORE_BOTH)],
    });
    const result = compareFlexWithCodex(flex, codex);
    expect(result.result).toBe('match');
    expect(result.compared.executions).toBe(1);
  });

  it('flags an execution only one read lists inside both coverage windows', () => {
    const flex = snapshot('ibkr-flex', {
      executions: [
        ...baseExecutions(),
        execution('T3', 'SYNA', 'SELL', 1, '2026-11-25T15:00:00.000Z'),
      ],
    });
    const result = compareFlexWithCodex(flex, snapshot('ibkr-codex'));
    expect(result.result).toBe('differs');
    expect(result.executions).toEqual([
      expect.objectContaining({ onlyIn: 'flex', symbol: 'SYNA', side: 'SELL', quantity: 1 }),
    ]);
  });

  it('skips executions outside the shorter coverage window', () => {
    const flex = snapshot('ibkr-flex', {
      executions: [
        ...baseExecutions(),
        execution('OLD', 'SYNA', 'BUY', 2, '2026-06-01T15:00:00.000Z'),
      ],
    });
    const monthToDate = snapshot('ibkr-codex', { executionsFrom: '2026-11-01T00:00:00.000Z' });
    expect(compareFlexWithCodex(flex, monthToDate).result).toBe('match');
    // Without a start, Codex covers about 90 days, so a June trade is outside it too.
    expect(
      compareFlexWithCodex(flex, snapshot('ibkr-codex', { executionsFrom: undefined })).result
    ).toBe('match');
  });

  it('caps each list but keeps complete counts', () => {
    const count = MAX_LISTED_DIFFERENCES + 5;
    const extra = Array.from({ length: count }, (_, i) =>
      holding(1000 + i, `SYN${i}`, 'USD', 1, 1)
    );
    const result = compareFlexWithCodex(
      snapshot('ibkr-flex', { holdings: [...baseHoldings(), ...extra] }),
      snapshot('ibkr-codex')
    );
    expect(result.counts.holdings).toBe(count);
    expect(result.holdings).toHaveLength(MAX_LISTED_DIFFERENCES);
  });
});
