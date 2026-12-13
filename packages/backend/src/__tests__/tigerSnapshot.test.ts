import { describe, expect, it } from 'vitest';
import {
  TIGER_SNAPSHOT_MESSAGES as M,
  TigerOAuthError,
  tigerSnapshot,
  type TigerReads,
} from '../services/brokers/tigerSnapshot.js';
import {
  TIGER_ACCOUNT,
  TIGER_FIXTURE_NOW as NOW,
  currencyAsset,
  fundSegment,
  orderRow,
  positionRow,
  segment,
  tigerOrders,
  tigerReads,
} from './helpers/tiger.js';

type Row = Record<string, unknown>;
type Mutable = Omit<
  TigerReads,
  'firstPositions' | 'otherPositions' | 'secondPositions' | 'filledOrders'
> & {
  firstPositions: Row[];
  otherPositions: Row[];
  secondPositions: Row[];
  primeAssets: Row & { segments: Row[] };
  filledOrders: Row[];
};

function snapshotOf(edit: (reads: Mutable) => void = () => undefined) {
  const reads = tigerReads() as Mutable;
  edit(reads);
  return tigerSnapshot(reads);
}

/** Applies one edit to both position reads, so they still agree. */
function bothReads(edit: (positions: Row[]) => void) {
  return (reads: Mutable) => {
    edit(reads.firstPositions);
    edit(reads.secondPositions);
  };
}

function refusal(edit: (reads: Mutable) => void): TigerOAuthError {
  try {
    snapshotOf(edit);
  } catch (error) {
    expect(error).toBeInstanceOf(TigerOAuthError);
    return error as TigerOAuthError;
  }
  throw new Error('Expected the snapshot to be refused');
}

const securities = (reads: Mutable) => reads.primeAssets.segments[0];

describe('tigerSnapshot', () => {
  it('maps holdings, cash and executions', () => {
    const reads = tigerReads();
    expect(tigerSnapshot(reads)).toEqual({
      version: 1,
      source: 'tiger-oauth',
      storageLocation: 'Tiger',
      // The last 4 characters of the account: a saved credential binds to them.
      accountRef: '0001',
      readStartedAt: new Date(reads.readStartedAt).toISOString(),
      asOf: new Date(reads.asOf).toISOString(),
      holdings: [
        {
          instrumentId: 101,
          yahooSymbol: 'FAKE',
          currency: 'USD',
          quantity: 10,
          avgCostNative: 50, // average cost, not the first-in, first-out cost
          assetClass: 'STK',
        },
        {
          instrumentId: 202,
          yahooSymbol: 'Z99.SI',
          currency: 'SGD',
          quantity: 1000,
          avgCostNative: 1.5,
          assetClass: 'STK',
        },
      ],
      cash: {
        baseCurrency: 'USD',
        baseCash: 700,
        baseToUsd: 1,
        netCashUsd: 700,
        // HKD has no balance and no rate, so it is left out.
        balances: [
          { currency: 'USD', cashBalance: 1000, fxRateToUsd: 1 },
          { currency: 'SGD', cashBalance: -400, fxRateToUsd: 0.75 },
        ],
      },
      executions: [
        {
          id: '31227598058424321',
          symbol: 'FAKE',
          currency: 'USD',
          side: 'BUY',
          quantity: 10,
          date: new Date(NOW - 10 * 86_400_000).toISOString(),
        },
        {
          id: '31227598058424325',
          symbol: 'Z99',
          currency: 'SGD',
          side: 'SELL',
          quantity: 500,
          date: new Date(NOW - 5 * 86_400_000).toISOString(),
        },
      ],
      executionsFrom: new Date(reads.executionsFrom).toISOString(),
    });
  });

  it('never carries the account id', () => {
    expect(JSON.stringify(snapshotOf())).not.toContain(TIGER_ACCOUNT);
  });

  it('converts a non-USD base currency through the USD rate', () => {
    // SGD base: 1 USD = 1.25 SGD. USD 1,000 + SGD -400 = SGD 850.
    const snapshot = snapshotOf((reads) => {
      reads.primeAssets.segments[0] = segment({
        currency: 'SGD',
        cashBalance: 850,
        grossPositionValue: 600 * 1.25 + 2000,
        currencyAssets: [currencyAsset('USD', 1000, 1.25), currencyAsset('SGD', -400, 1)],
      });
    });
    expect(snapshot.cash).toEqual({
      baseCurrency: 'SGD',
      baseCash: 850,
      baseToUsd: 0.8,
      netCashUsd: 680,
      balances: [
        { currency: 'USD', cashBalance: 1000, fxRateToUsd: 1 },
        { currency: 'SGD', cashBalance: -400, fxRateToUsd: 0.8 },
      ],
    });
  });

  it('leaves out closed rows, non-stock orders, unfilled orders and later fills', () => {
    const snapshot = snapshotOf((reads) => {
      bothReads((positions) =>
        positions.push(positionRow({ contractId: 303, positionQty: 0, marketValue: 0 }))
      )(reads);
      reads.filledOrders.push(
        orderRow({ id: '31227598058424330', secType: 'OPT', symbol: 'FAKE 261218C00050000' }),
        orderRow({ id: '31227598058424331', filledQuantity: 0 }),
        orderRow({ id: '31227598058424332', latestTime: reads.asOf + 1 }),
        orderRow({ id: '31227598058424333', latestTime: reads.executionsFrom - 1 })
      );
    });
    expect(snapshot.holdings.map((h) => h.instrumentId)).toEqual([101, 202]);
    expect(snapshot.executions.map((e) => e.id)).toEqual([
      '31227598058424321',
      '31227598058424325',
    ]);
  });

  it('applies the filled quantity scale for fractional shares', () => {
    const snapshot = snapshotOf((reads) => {
      reads.filledOrders = [orderRow({ filledQuantity: 1525, filledQuantityScale: 2 })];
    });
    expect(snapshot.executions[0].quantity).toBe(15.25);
  });

  it('accepts holdings listed in a different order in each read', () => {
    const snapshot = snapshotOf((reads) => reads.firstPositions.reverse());
    expect(snapshot.holdings).toHaveLength(2);
  });

  it('refuses cash in the fund segment, even when Tiger says it is consolidated', () => {
    // Tiger does not document that consolidation folds fund cash into the securities
    // segment, so the snapshot could leave it out.
    const error = refusal((reads) => {
      securities(reads).consolidatedSegTypes = ['SEC', 'FUND'];
      reads.primeAssets.segments[1] = fundSegment({ cashBalance: 50 });
    });
    expect(error).toMatchObject({ statusCode: 422, message: M.segments });
  });

  it('accepts closed rows from the non-stock reads', () => {
    const snapshot = snapshotOf((reads) => {
      reads.otherPositions = [positionRow({ secType: 'OPT', positionQty: 0, marketValue: 0 })];
    });
    expect(snapshot.holdings).toHaveLength(2);
  });

  it.each<[string, (reads: Mutable) => void, string]>([
    [
      'an option position',
      bothReads((p) => Object.assign(p[0], { secType: 'OPT', multiplier: 100 })),
      M.nonStock,
    ],
    [
      'a stock with a multiplier',
      bothReads((p) => Object.assign(p[0], { multiplier: 10 })),
      M.nonStock,
    ],
    [
      'a short position',
      bothReads((p) => Object.assign(p[0], { positionQty: -10, marketValue: -600 })),
      M.short,
    ],
    [
      'a Hong Kong holding',
      bothReads((p) => Object.assign(p[0], { market: 'HK', currency: 'HKD', symbol: '00700' })),
      M.market,
    ],
    ['an unknown market', bothReads((p) => Object.assign(p[0], { market: 'MOON' })), M.market],
    [
      'a currency that does not match the market',
      bothReads((p) => Object.assign(p[1], { currency: 'USD' })),
      M.market,
    ],
    [
      'a market name from the object prototype',
      bothReads((p) => Object.assign(p[0], { market: 'toString' })),
      M.market,
    ],
    ['a class share ticker', bothReads((p) => Object.assign(p[0], { symbol: 'FAKE.B' })), M.symbol],
    ['a ticker with markup', bothReads((p) => Object.assign(p[0], { symbol: '<b>' })), M.symbol],
    [
      'a contract id above Int32',
      bothReads((p) => Object.assign(p[0], { contractId: 2_147_483_648 })),
      M.contract,
    ],
    ['a zero contract id', bothReads((p) => Object.assign(p[0], { contractId: 0 })), M.contract],
    [
      'a fractional contract id',
      bothReads((p) => Object.assign(p[0], { contractId: 101.5 })),
      M.contract,
    ],
    [
      'a market value that is not quantity × price',
      bothReads((p) => Object.assign(p[0], { marketValue: 6000 })),
      M.positionValue,
    ],
    [
      'stock values that do not reach the segment total',
      (reads) => (securities(reads).grossPositionValue = 2500),
      M.securitiesTally,
    ],
    [
      'an open option from the non-stock reads',
      (reads) => (reads.otherPositions = [positionRow({ secType: 'OPT', multiplier: 100 })]),
      M.nonStock,
    ],
    [
      // Signed values cancel in Tiger's segment total, so the tally alone would pass.
      'offsetting long and short options',
      (reads) =>
        (reads.otherPositions = [
          positionRow({ secType: 'OPT', multiplier: 100, positionQty: 1, marketValue: 500 }),
          positionRow({ secType: 'OPT', multiplier: 100, positionQty: -1, marketValue: -500 }),
        ]),
      M.nonStock,
    ],
    [
      'a fund holding from the non-stock reads',
      (reads) => (reads.otherPositions = [{ account: TIGER_ACCOUNT, positionQty: 0.5 }]),
      M.nonStock,
    ],
    [
      'a non-stock row for another account',
      (reads) => (reads.otherPositions = [{ account: '1', positionQty: 0 }]),
      M.unreadable,
    ],
    [
      'a non-stock row without a quantity',
      (reads) => (reads.otherPositions = [{ account: TIGER_ACCOUNT }]),
      M.unreadable,
    ],
    [
      'fund holdings in their own segment',
      (reads) => (reads.primeAssets.segments[1] = fundSegment({ grossPositionValue: 100 })),
      M.segments,
    ],
    [
      'a futures segment with cash',
      (reads) => reads.primeAssets.segments.push(segment({ category: 'C', grossPositionValue: 0 })),
      M.segments,
    ],
    [
      'currency cash that does not tally',
      (reads) => (securities(reads).cashBalance = 900),
      M.cashTally,
    ],
    [
      'a cash currency without a rate',
      (reads) => ((securities(reads).currencyAssets as Row[])[2].cashBalance = 5),
      M.rates,
    ],
    [
      'a held currency without a rate',
      (reads) =>
        (securities(reads).currencyAssets = [
          currencyAsset('USD', 1000, 1),
          currencyAsset('SGD', 0),
        ]),
      M.rates,
    ],
    [
      'a base currency rate other than one',
      (reads) => ((securities(reads).currencyAssets as Row[])[0].forexRate = 1.01),
      M.rates,
    ],
    [
      'a non-USD base without a USD rate',
      (reads) =>
        (reads.primeAssets.segments[0] = segment({
          currency: 'SGD',
          cashBalance: -400,
          grossPositionValue: 2000 + 600 / 0.75,
          currencyAssets: [currencyAsset('SGD', -400, 1)],
        })),
      M.rates,
    ],
    ['no securities segment', (reads) => (securities(reads).category = 'X'), M.unreadable],
    [
      'two securities segments',
      (reads) => reads.primeAssets.segments.push(segment()),
      M.unreadable,
    ],
    [
      'duplicate cash currencies',
      (reads) => (securities(reads).currencyAssets as Row[]).push(currencyAsset('USD', 0, 1)),
      M.unreadable,
    ],
    ['assets for another account', (reads) => (reads.primeAssets.accountId = '1'), M.unreadable],
    [
      'positions for another account',
      bothReads((p) => Object.assign(p[0], { account: '1' })),
      M.unreadable,
    ],
    [
      'orders for another account',
      (reads) => Object.assign(reads.filledOrders[0], { account: '1' }),
      M.unreadable,
    ],
    ['a position without a quantity', bothReads((p) => delete p[0].positionQty), M.unreadable],
    [
      'a non-finite value',
      bothReads((p) => Object.assign(p[0], { latestPrice: Number.POSITIVE_INFINITY })),
      M.unreadable,
    ],
    [
      'a negative average cost',
      bothReads((p) => Object.assign(p[0], { averageCostByAverage: -1 })),
      M.unreadable,
    ],
    [
      'an order id rounded to a number',
      (reads) => Object.assign(reads.filledOrders[0], { id: 31227598058424320 }),
      M.unreadable,
    ],
    [
      'an order side FolioBuddy cannot read',
      (reads) => Object.assign(reads.filledOrders[0], { action: 'SELL_SHORT' }),
      M.orderSide,
    ],
    [
      'an order ticker with markup',
      (reads) => Object.assign(reads.filledOrders[0], { symbol: '<script>' }),
      M.unreadable,
    ],
    [
      'positions that are not a list',
      (reads) => ((reads as TigerReads).secondPositions = { items: [] }),
      M.unreadable,
    ],
    ['reads in the wrong order', (reads) => (reads.asOf = reads.readStartedAt - 1), M.unreadable],
  ])('refuses %s', (_label, edit, message) => {
    expect(refusal(edit)).toMatchObject({ reason: 'unsupported', statusCode: 422, message });
  });

  it.each<[string, (reads: Mutable) => void]>([
    [
      'a quantity change',
      (reads) => Object.assign(reads.secondPositions[0], { positionQty: 11, marketValue: 660 }),
    ],
    ['a new holding', (reads) => reads.secondPositions.push(positionRow({ contractId: 404 }))],
    ['a cost change', (reads) => (reads.secondPositions[1].averageCostByAverage = 1.6)],
  ])('asks for another sync after %s between the two reads', (_label, edit) => {
    expect(refusal(edit)).toMatchObject({ reason: 'changed', statusCode: 409, message: M.changed });
  });

  it('refuses duplicate contracts and orders through the shared snapshot check', () => {
    const duplicateContract = () =>
      snapshotOf((reads) => {
        bothReads((p) => p.push(positionRow({ symbol: 'FAKEB' })))(reads);
        securities(reads).grossPositionValue = 2700;
      });
    expect(duplicateContract).toThrow('unsupported data');
    const duplicateOrder = () => snapshotOf((reads) => reads.filledOrders.push(tigerOrders()[0]));
    expect(duplicateOrder).toThrow('unsupported data');
  });

  it('accepts numeric account ids and nullable optional fields', () => {
    const snapshot = snapshotOf((reads) => {
      reads.account = '99990001';
      bothReads((p) => p.forEach((row) => (row.account = 99990001)))(reads);
      (securities(reads).currencyAssets as Row[])[2].forexRate = null;
      reads.primeAssets.segments = [securities(reads)];
      reads.filledOrders[0].filledQuantityScale = null;
    });
    expect(snapshot.holdings).toHaveLength(2);
  });
});
