import { describe, expect, it } from 'vitest';
import { AppError } from '../middleware/errorHandler.js';
import {
  FLEX_REPORT_MESSAGES as M,
  IbkrFlexError,
  ibkrFlexReportSnapshot,
} from '../services/brokers/ibkrFlexReport.js';
import { flexDateInstant, flexDateTimeInstant } from '../services/brokers/flexTime.js';
import {
  FLEX_FIXTURE_NOW as NOW,
  cashRow,
  flexReport,
  positionRow,
  rateRow,
  tradeRow,
  type FlexFixture,
} from './helpers/ibkrFlex.js';

const DAY_MS = 86_400_000;
const snapshotOf = (change?: (fixture: FlexFixture) => void, now = NOW) =>
  ibkrFlexReportSnapshot(flexReport(change), now);

/** Asserts a fail-closed 422 with the given fixed message. */
function expectUnsupported(change: (fixture: FlexFixture) => void, message: string, now = NOW) {
  try {
    snapshotOf(change, now);
  } catch (error) {
    expect(error).toBeInstanceOf(IbkrFlexError);
    expect(error).toMatchObject({ reason: 'unsupported', statusCode: 422, message });
    return;
  }
  throw new Error('Expected the report to be refused');
}

describe('ibkrFlexReportSnapshot', () => {
  it('maps a synthetic Activity Flex report to a broker snapshot', () => {
    expect(snapshotOf()).toEqual({
      version: 1,
      source: 'ibkr-flex',
      storageLocation: 'IBKR',
      // 23:59:59 EST on toDate 2026-11-30. readStartedAt is the report close, not fetch time.
      readStartedAt: '2026-12-01T04:59:59.000Z',
      asOf: '2026-12-01T04:59:59.000Z',
      holdings: [
        {
          instrumentId: 101,
          yahooSymbol: 'TEST',
          currency: 'USD',
          quantity: 20,
          avgCostNative: 41.125,
          assetClass: 'STK',
        },
        {
          instrumentId: 202,
          yahooSymbol: '9999.T',
          currency: 'JPY',
          quantity: 100,
          avgCostNative: 2400.5,
          assetClass: 'STK',
        },
        {
          instrumentId: 303,
          yahooSymbol: 'FAKEO.OL',
          currency: 'NOK',
          quantity: 30,
          avgCostNative: 11,
          assetClass: 'STK',
        },
      ],
      cash: {
        baseCurrency: 'USD',
        baseCash: -102.5,
        baseToUsd: 1,
        netCashUsd: -102.5,
        balances: [
          { currency: 'JPY', cashBalance: -45000, fxRateToUsd: 0.0065 },
          { currency: 'NOK', cashBalance: 1000, fxRateToUsd: 0.09 },
          { currency: 'USD', cashBalance: 100, fxRateToUsd: 1 },
        ],
      },
      executions: [
        // 10:30 EDT
        {
          id: '9000001',
          symbol: 'TEST',
          currency: 'USD',
          side: 'BUY',
          quantity: 10,
          date: '2026-06-15T14:30:00.000Z',
        },
        // 20:00 EST, the evening before the Tokyo trade date. The `.T` suffix is stripped.
        {
          id: '9000003',
          symbol: '9999',
          currency: 'JPY',
          side: 'SELL',
          quantity: 50,
          date: '2026-11-27T01:00:00.000Z',
        },
        // 04:05 EDT: daylight time started on 8 March 2026.
        {
          id: '9000004',
          symbol: 'FAKEO',
          currency: 'NOK',
          side: 'BUY',
          quantity: 30,
          date: '2026-03-10T08:05:00.000Z',
        },
      ],
      // 00:00 EST on fromDate 2025-12-01.
      executionsFrom: '2025-12-01T05:00:00.000Z',
      // Last 4 characters of the fictional account DU0000000. Never the whole id.
      accountRef: '0000',
    });
  });

  it('maps a Tokyo ticker with or without the Flex suffix to the same Yahoo symbol', () => {
    const bare = snapshotOf((f) => (f.positions[1].symbol = '9999'));
    expect(bare.holdings[1].yahooSymbol).toBe('9999.T');
    const korea = snapshotOf((f) => {
      Object.assign(f.positions[1], {
        symbol: '000001.KS',
        listingExchange: 'KRX',
        currency: 'KRW',
      });
      f.cash[1] = cashRow('KRW', '-45000');
      f.rates.push(rateRow('20261130', 'KRW', '0.0065'));
    });
    expect(korea.holdings[1].yahooSymbol).toBe('000001.KS');
  });

  it('skips closed positions and non-stock trades', () => {
    const snapshot = snapshotOf((f) => {
      f.positions[0].position = '0';
      f.positions[0].positionValue = '0';
      f.trades.push(
        tradeRow({ assetCategory: 'OPT', symbol: 'TEST  261218C00050000', tradeID: '9000005' })
      );
    });
    expect(snapshot.holdings.map((h) => h.instrumentId)).toEqual([202, 303]);
    expect(snapshot.executions.map((e) => e.id)).toEqual(['9000001', '9000003', '9000004']);
  });

  it('accepts empty sections', () => {
    const snapshot = snapshotOf((f) => {
      f.positions = [];
      f.trades = [];
    });
    expect(snapshot.holdings).toEqual([]);
    expect(snapshot.executions).toEqual([]);
  });

  it('uses only the conversion rates for the report date', () => {
    // Other days' rates are ignored, even when they would break the tally.
    const snapshot = snapshotOf((f) => f.rates.push(rateRow('20261129', 'JPY', '9')));
    expect(snapshot.cash.balances[0].fxRateToUsd).toBe(0.0065);
    expectUnsupported((f) => f.rates.splice(3, 1), M.rates); // no JPY rate on the report date
    expectUnsupported((f) => f.rates.push(rateRow('20261130', 'JPY', '0.0066')), M.rates);
    expectUnsupported((f) => f.rates.push(rateRow('20261130', 'SGD', '0.77', 'EUR')), M.rates);
    expectUnsupported((f) => (f.rates[3].rate = '0'), M.rates);
  });

  it('converts a non-USD base currency with the report-date USD rate', () => {
    const snapshot = snapshotOf((f) => {
      f.account.currency = 'SGD';
      // 500 SGD + 100 USD × 1.35 - 10,000 JPY × 0.0088 = 547 SGD
      f.cash = [
        cashRow('BASE_SUMMARY', '547'),
        cashRow('JPY', '-10000'),
        cashRow('SGD', '500'),
        cashRow('USD', '100'),
      ];
      f.rates = [
        rateRow('20261130', 'JPY', '0.0088', 'SGD'),
        rateRow('20261130', 'USD', '1.35', 'SGD'),
      ];
    });
    expect(snapshot.cash.baseCurrency).toBe('SGD');
    expect(snapshot.cash.baseToUsd).toBeCloseTo(1 / 1.35, 12);
    expect(snapshot.cash.netCashUsd).toBeCloseTo(547 / 1.35, 9);
    expect(snapshot.cash.balances).toEqual([
      { currency: 'JPY', cashBalance: -10000, fxRateToUsd: 0.0088 / 1.35 },
      { currency: 'SGD', cashBalance: 500, fxRateToUsd: 1 / 1.35 },
      { currency: 'USD', cashBalance: 100, fxRateToUsd: 1 },
    ]);
  });

  describe('cash completeness', () => {
    it('refuses currency cash that does not tally with the base summary', () => {
      expectUnsupported((f) => f.cash.splice(2, 1), M.cashTally); // NOK row missing
      expectUnsupported((f) => (f.cash[0].endingCash = '-102.7'), M.cashTally);
      // Printed rounding within 0.1 base units is accepted.
      expect(snapshotOf((f) => (f.cash[0].endingCash = '-102.45')).cash.baseCash).toBe(-102.45);
    });

    it('needs exactly one base summary and one row per currency', () => {
      expectUnsupported((f) => f.cash.shift(), M.cash);
      expectUnsupported((f) => f.cash.push(cashRow('BASE_SUMMARY', '-102.5')), M.cash);
      expectUnsupported((f) => f.cash.push(cashRow('USD', '0')), M.cash);
      expectUnsupported((f) => (f.cash[1].levelOfDetail = 'Summary'), M.cash);
      expectUnsupported((f) => (f.cash[1].toDate = '20261127'), M.cash);
      expectUnsupported((f) => f.cash.push(cashRow('XAU', '0')), M.rates);
    });
  });

  describe('holdings', () => {
    it('fails closed on a non-stock open position', () => {
      expectUnsupported((f) => (f.positions[0].assetCategory = 'OPT'), M.nonStock);
      expectUnsupported((f) => (f.positions[0].assetCategory = 'CASH'), M.nonStock);
      expectUnsupported((f) => (f.positions[0].multiplier = '100'), M.nonStock);
    });

    it('fails closed on shorts, lots, stale rows and inconsistent values', () => {
      expectUnsupported((f) => (f.positions[0].position = '-20'), M.short);
      expectUnsupported((f) => (f.positions[0].levelOfDetail = 'LOT'), M.positionsLevel);
      expectUnsupported((f) => (f.positions[0].reportDate = '20261127'), M.positionDate);
      expectUnsupported((f) => (f.positions[0].positionValue = '1002'), M.positionValue);
    });

    it('refuses an unsupported venue the same way as the Codex path (409)', () => {
      const change = (f: FlexFixture) =>
        Object.assign(f.positions[0], { listingExchange: 'SEHK', currency: 'HKD' });
      expect(() => snapshotOf(change)).toThrow(AppError);
      expect(() => snapshotOf(change)).toThrow('IBKR exchange/currency needs review');
      expect(() => snapshotOf((f) => (f.positions[1].symbol = '9999.KS'))).toThrow(
        'IBKR instrument description needs a verified exchange ticker'
      );
    });

    it('lets the shared snapshot schema reject what it owns', () => {
      expect(() =>
        snapshotOf((f) => f.positions.push(positionRow({ symbol: 'OTHER', conid: '101' })))
      ).toThrow('The broker returned unsupported data for this sync. Review your account.');
    });
  });

  describe('executions', () => {
    it('refuses cancellations, order-level rows and sign mismatches', () => {
      expectUnsupported((f) => (f.trades[1].buySell = 'BUY (Ca.)'), M.tradeSide);
      expectUnsupported((f) => (f.trades[1].quantity = '-10'), M.tradeSide);
      expectUnsupported((f) => (f.trades[1].levelOfDetail = 'ORDER'), M.tradesLevel);
      const withOrder = flexReport().replace('</Trades>', '<Order symbol="TEST" />\n</Trades>');
      expect(() => ibkrFlexReportSnapshot(withOrder, NOW)).toThrow(M.tradesLevel);
    });

    it('refuses a trade after the report close or before its coverage', () => {
      expectUnsupported((f) => (f.trades[1].dateTime = '20261201;000000'), M.tradeDate);
      expect(() => snapshotOf((f) => (f.trades[1].dateTime = '20251130;235959'))).toThrow(
        'The broker returned unsupported data for this sync. Review your account.'
      );
    });
  });

  describe('report shape', () => {
    it('needs every expected section exactly once and nothing else', () => {
      expectUnsupported((f) => (f.extraSections = '<EquitySummaryInBase />'), M.query);
      expectUnsupported((f) => (f.extraSections = '<OpenPositions />'), M.query);
      expectUnsupported((f) => (f.response.type = 'TCF'), M.query);
      const xml = flexReport().replace(/<Trades>[\s\S]*<\/Trades>/, '');
      expect(() => ibkrFlexReportSnapshot(xml, NOW)).toThrow(M.query);
    });

    it('needs exactly one account', () => {
      const xml = flexReport().replace('count="1"', 'count="2"');
      expect(() => ibkrFlexReportSnapshot(xml, NOW)).toThrow(M.account);
      expectUnsupported((f) => (f.account.accountId = 'DU0000001'), M.account);
      expectUnsupported((f) => (f.statement.accountId = ''), M.account);
    });

    it('refuses malformed or hostile XML with one fixed message', () => {
      for (const xml of [
        '',
        'not xml',
        '<!DOCTYPE x [<!ENTITY a "aaaa">]><FlexQueryResponse type="AF" />',
        flexReport().slice(0, -5),
        flexReport().replace('TEST &amp; SONS', 'TEST &bogus; SONS'),
      ])
        expect(() => ibkrFlexReportSnapshot(xml, NOW)).toThrow(M.unreadable);
      expectUnsupported((f) => (f.positions[0].position = '1e3'), M.unreadable);
      expectUnsupported((f) => (f.positions[0].position = 'Infinity'), M.unreadable);
      expectUnsupported((f) => (f.trades[1].tradeID = '<script>'), M.unreadable);
    });
  });

  describe('dates and freshness', () => {
    it('needs the yyyyMMdd and yyyyMMdd;HHmmss formats', () => {
      expectUnsupported((f) => (f.statement.toDate = '2026-11-30'), M.dateFormat);
      expectUnsupported((f) => (f.statement.whenGenerated = '20261201 112034'), M.dateFormat);
      expectUnsupported((f) => (f.trades[1].dateTime = '20260615;10:30:00'), M.dateFormat);
      expectUnsupported((f) => (f.trades[1].dateTime = '20260231;103000'), M.dateFormat);
      // 02:30 on 8 March 2026 does not exist in US/Eastern.
      expectUnsupported((f) => (f.trades[1].dateTime = '20260308;023000'), M.dateFormat);
    });

    it('refuses a report that is stale, unclosed or from the future', () => {
      expectUnsupported(() => {}, M.period, NOW + 8 * DAY_MS);
      // A report generated before its last day closed holds intraday data.
      expectUnsupported((f) => (f.statement.whenGenerated = '20261130;160000'), M.period);
      expectUnsupported(() => {}, M.period, Date.parse('2026-12-01T16:00:00Z'));
      expectUnsupported((f) => (f.statement.fromDate = '20261201'), M.period);
    });
  });
});

describe('flex time helpers', () => {
  it('converts US/Eastern wall clocks across daylight saving changes', () => {
    expect(flexDateTimeInstant('20260115;093000')).toBe(Date.parse('2026-01-15T14:30:00Z'));
    expect(flexDateTimeInstant('20260715;093000')).toBe(Date.parse('2026-07-15T13:30:00Z'));
    // The repeated 01:30 on 1 November 2026 resolves to its first (EDT) occurrence.
    expect(flexDateTimeInstant('20261101;013000')).toBe(Date.parse('2026-11-01T05:30:00Z'));
    expect(flexDateTimeInstant('20260308;023000')).toBeNull();
    expect(flexDateInstant('20261130', 'end')).toBe(Date.parse('2026-12-01T04:59:59Z'));
    expect(flexDateInstant('20260601', 'start')).toBe(Date.parse('2026-06-01T04:00:00Z'));
  });

  it('refuses anything but the exact formats and real calendar values', () => {
    for (const value of ['20261301', '20260230', '0099010', '2026113', '20261130Z', ' 20261130'])
      expect(flexDateInstant(value, 'start')).toBeNull();
    for (const value of ['20261130;240000', '20261130;236000', '20261130;235960', '20261130;1200'])
      expect(flexDateTimeInstant(value)).toBeNull();
  });
});
