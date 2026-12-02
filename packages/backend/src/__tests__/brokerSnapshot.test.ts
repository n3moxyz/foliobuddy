import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ibkrCaptureSnapshot } from '../services/brokers/ibkrCodex.js';
import { parseBrokerSnapshot, type BrokerSnapshot } from '../services/brokers/snapshot.js';
import { fictionalIbkrCapture } from './helpers/ibkr.js';

const NOW = new Date();

function validSnapshot(): BrokerSnapshot {
  return {
    version: 1,
    source: 'ibkr-flex',
    storageLocation: 'IBKR',
    readStartedAt: '2026-11-30T21:00:00.000Z',
    asOf: '2026-11-30T21:00:00.000Z',
    holdings: [
      {
        instrumentId: 101,
        yahooSymbol: '7203.T',
        currency: 'JPY',
        quantity: 100,
        avgCostNative: 2500,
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
    executions: [
      {
        id: 'exec-1',
        symbol: '7203',
        currency: 'JPY',
        side: 'BUY',
        quantity: 100,
        date: '2026-11-20T01:00:00.000Z',
      },
    ],
    executionsFrom: '2025-12-01T00:00:00.000Z',
  };
}

describe('Codex IBKR capture → broker snapshot', () => {
  it('maps holdings, cash and executions from the second read', () => {
    const snapshot = ibkrCaptureSnapshot(fictionalIbkrCapture(NOW));
    expect(snapshot).toMatchObject({
      source: 'ibkr-codex',
      storageLocation: 'IBKR',
      readStartedAt: NOW.toISOString(),
      asOf: NOW.toISOString(),
      holdings: [
        {
          instrumentId: 101,
          yahooSymbol: 'TEST',
          currency: 'USD',
          quantity: 20,
          avgCostNative: 41.125,
          assetClass: 'STK',
        },
      ],
      cash: { baseCurrency: 'USD', baseCash: -200, netCashUsd: -200 },
      executions: [],
    });
    expect(snapshot.cash.balances.map((b) => b.currency)).toEqual(['USD', 'JPY']);
  });

  it('leaves out contracts IBKR reports at zero', () => {
    const capture = fictionalIbkrCapture(NOW);
    for (const sample of [capture.first, capture.second]) {
      sample.positions = [{ ...sample.positions[0], position: 0, market_value: 0 }];
      sample.balances = sample.balances.map((b) => ({ ...b, stock_market_value: 0 }));
      sample.summary = { ...sample.summary, gross_position_value: 0, net_liquidation: -200 };
    }
    expect(ibkrCaptureSnapshot(capture).holdings).toEqual([]);
  });

  it('still runs every capture check before mapping', () => {
    const capture = fictionalIbkrCapture(NOW);
    capture.second.positions[0].position = 21;
    expect(() => ibkrCaptureSnapshot(capture)).toThrow('IBKR holdings changed between reads');
    expect(() => ibkrCaptureSnapshot({ version: 2 })).toThrow('IBKR returned unsupported data');
  });
});

describe('broker snapshot validation', () => {
  it('accepts a complete snapshot', () => {
    expect(parseBrokerSnapshot(validSnapshot())).toEqual(validSnapshot());
  });

  const hostile: Array<[string, (s: any) => void]> = [
    ['an unknown version', (s) => (s.version = 2)],
    ['an unknown source', (s) => (s.source = 'binance-api-key')],
    ['an unsupported location', (s) => (s.storageLocation = 'Binance')],
    ['a read that starts after its data', (s) => (s.readStartedAt = '2026-12-01T00:00:00.000Z')],
    ['a non-ISO timestamp', (s) => (s.asOf = 'yesterday')],
    ['an infinite quantity', (s) => (s.holdings[0].quantity = Infinity)],
    ['NaN cost', (s) => (s.holdings[0].avgCostNative = NaN)],
    ['a zero quantity', (s) => (s.holdings[0].quantity = 0)],
    ['a negative cost', (s) => (s.holdings[0].avgCostNative = -1)],
    ['a contract id beyond Int32', (s) => (s.holdings[0].instrumentId = 2147483648)],
    ['a fractional contract id', (s) => (s.holdings[0].instrumentId = 1.5)],
    ['a lowercase ticker', (s) => (s.holdings[0].yahooSymbol = 'aapl')],
    ['a ticker with markup', (s) => (s.holdings[0].yahooSymbol = 'AAPL<script>')],
    ['a ticker with spaces', (s) => (s.holdings[0].yahooSymbol = 'AAPL; DROP')],
    ['an over-long ticker', (s) => (s.holdings[0].yahooSymbol = 'A'.repeat(121))],
    ['a non-ISO currency', (s) => (s.holdings[0].currency = 'usd')],
    ['an option position', (s) => (s.holdings[0].assetClass = 'OPT')],
    ['duplicate contracts', (s) => s.holdings.push({ ...s.holdings[0] })],
    [
      'too many holdings',
      (s) =>
        (s.holdings = Array.from({ length: 101 }, (_, i) => ({
          ...s.holdings[0],
          instrumentId: i + 1,
        }))),
    ],
    ['duplicate cash currencies', (s) => s.cash.balances.push({ ...s.cash.balances[0] })],
    ['a zero FX rate', (s) => (s.cash.balances[1].fxRateToUsd = 0)],
    ['a non-finite cash total', (s) => (s.cash.netCashUsd = -Infinity)],
    ['duplicate executions', (s) => s.executions.push({ ...s.executions[0] })],
    [
      'an execution before its coverage',
      (s) => (s.executions[0].date = '2025-01-01T00:00:00.000Z'),
    ],
    ['coverage that starts after the read', (s) => (s.executionsFrom = '2026-12-01T00:00:00.000Z')],
    ['an over-long execution id', (s) => (s.executions[0].id = 'x'.repeat(101))],
    ['a zero execution quantity', (s) => (s.executions[0].quantity = 0)],
    ['an unknown side', (s) => (s.executions[0].side = 'SHORT')],
    [
      'too many executions',
      (s) =>
        (s.executions = Array.from({ length: 2001 }, (_, i) => ({
          ...s.executions[0],
          id: `e${i}`,
        }))),
    ],
    ['a missing cash block', (s) => delete s.cash],
    ['a whole account id', (s) => (s.accountRef = 'U1234567')],
    ['an account ref with markup', (s) => (s.accountRef = '<b>1')],
  ];

  it.each(hostile)('rejects %s with a generic 422', (_label, mutate) => {
    const snapshot: any = structuredClone(validSnapshot());
    mutate(snapshot);
    let error: any;
    try {
      parseBrokerSnapshot(snapshot);
    } catch (caught) {
      error = caught;
    }
    expect(error?.statusCode).toBe(422);
    expect(error.message).toBe(
      'The broker returned unsupported data for this sync. Review your account.'
    );
  });

  it('rejects input that is not an object', () => {
    for (const raw of [null, undefined, 'snapshot', 42, []])
      expect(() => parseBrokerSnapshot(raw)).toThrow('unsupported data');
  });
});

describe('read-only broker code', () => {
  it('contains no order, transfer or trade-write call', () => {
    const dir = join(fileURLToPath(new URL('.', import.meta.url)), '../services/brokers');
    const forbidden =
      /place_?order|cancel_?order|modify_?order|preview_?order|api\.trade:write|withdraw|transfer_?funds/i;
    const files = readdirSync(dir).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files)
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(forbidden);
  });
});
