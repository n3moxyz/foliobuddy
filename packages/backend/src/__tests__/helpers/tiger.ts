/**
 * SYNTHETIC Tiger OAuth2 gateway replies for tests. Every account id, ticker, quantity, price,
 * rate, order id and token here is made up. The repo is public: never paste a real reply.
 *
 * Field names follow the Phase 0 replies (names only) and Tiger's public API docs, recorded in
 * docs/plans/2026-12-01-read-only-broker-connectors.md.
 */
import type { TigerReads } from '../../services/brokers/tigerSnapshot.js';

/** 10:00 in Singapore on a weekday: when an on-demand sync might run. */
export const TIGER_FIXTURE_NOW = Date.parse('2026-12-02T02:00:00.000Z');
export const TIGER_ACCOUNT = '99990001';
const DAY_MS = 86_400_000;

type Row = Record<string, unknown>;

export const READ_ONLY_SCOPE = 'api.trade:read api.basic:read api.account:read';

/** An unsigned JWT with the claim names Tiger's access token carries. */
export function tigerJwt(claims: Row = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {
    accounts: [TIGER_ACCOUNT],
    scope: READ_ONLY_SCOPE,
    sub: 'fake-subject',
    tenant_id: 'fake-tenant',
    iat: Math.floor(TIGER_FIXTURE_NOW / 1000),
    exp: Math.floor(TIGER_FIXTURE_NOW / 1000) + 3600,
    ...claims,
  };
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.ZmFrZS1zaWduYXR1cmU`;
}

export function positionRow(overrides: Row = {}): Row {
  return {
    account: TIGER_ACCOUNT,
    contractId: 101,
    symbol: 'FAKE',
    identifier: 'FAKE',
    name: 'Fake Corp',
    market: 'US',
    currency: 'USD',
    secType: 'STK',
    multiplier: 1,
    position: 10,
    positionScale: 0,
    positionQty: 10,
    salableQty: 10,
    averageCost: 48,
    averageCostByAverage: 50,
    latestPrice: 60,
    marketValue: 600,
    unrealizedPnl: 100,
    updateTimestamp: TIGER_FIXTURE_NOW - 60_000,
    categories: [],
    ...overrides,
  };
}

/** A US holding worth 600 USD and a Singapore holding worth 2,000 SGD (1,500 USD). */
export function tigerPositions(): Row[] {
  return [
    positionRow(),
    positionRow({
      contractId: 202,
      symbol: 'Z99',
      identifier: 'Z99',
      name: 'Fake Holdings',
      market: 'SG',
      currency: 'SGD',
      position: 1000,
      positionQty: 1000,
      salableQty: 1000,
      averageCost: 1.4,
      averageCostByAverage: 1.5,
      latestPrice: 2,
      marketValue: 2000,
    }),
  ];
}

export function currencyAsset(currency: string, cashBalance: number, forexRate?: number): Row {
  return {
    currency,
    cashBalance,
    cashAvailableForTrade: cashBalance,
    ...(forexRate === undefined ? {} : { forexRate }),
  };
}

export function segment(overrides: Row = {}): Row {
  return {
    category: 'S',
    currency: 'USD',
    capability: 'RegTMargin',
    cashBalance: 700,
    cashAvailableForTrade: 700,
    grossPositionValue: 2100,
    netLiquidation: 2800,
    consolidatedSegTypes: ['SEC', 'FUND'],
    // USD 1,000 + SGD -400 at 0.75 = USD 700. HKD has no balance and no rate.
    currencyAssets: [
      currencyAsset('USD', 1000, 1),
      currencyAsset('SGD', -400, 0.75),
      currencyAsset('HKD', 0),
    ],
    ...overrides,
  };
}

export function primeAssets(segments: Row[] = [segment(), fundSegment()]): Row {
  return { accountId: TIGER_ACCOUNT, updateTimestamp: TIGER_FIXTURE_NOW, segments };
}

export function fundSegment(overrides: Row = {}): Row {
  return segment({
    category: 'F',
    cashBalance: 0,
    cashAvailableForTrade: 0,
    grossPositionValue: 0,
    netLiquidation: 0,
    consolidatedSegTypes: [],
    currencyAssets: [],
    ...overrides,
  });
}

/** Order ids are above 2^53, as Tiger's are. Fixtures keep them as strings. */
export function orderRow(overrides: Row = {}): Row {
  return {
    id: '31227598058424321',
    orderId: 11,
    externalId: '11',
    account: TIGER_ACCOUNT,
    symbol: 'FAKE',
    identifier: 'FAKE',
    name: 'Fake Corp',
    market: 'US',
    currency: 'USD',
    secType: 'STK',
    action: 'BUY',
    orderType: 'LMT',
    limitPrice: 50,
    totalQuantity: 10,
    totalQuantityScale: 0,
    filledQuantity: 10,
    filledQuantityScale: 0,
    avgFillPrice: 50,
    commission: 1.99,
    status: 'Filled',
    openTime: TIGER_FIXTURE_NOW - 10 * DAY_MS - 60_000,
    latestTime: TIGER_FIXTURE_NOW - 10 * DAY_MS,
    updateTime: TIGER_FIXTURE_NOW - 10 * DAY_MS,
    ...overrides,
  };
}

export function tigerOrders(): Row[] {
  return [
    orderRow(),
    orderRow({
      id: '31227598058424325',
      orderId: 12,
      symbol: 'Z99',
      identifier: 'Z99',
      market: 'SG',
      currency: 'SGD',
      action: 'SELL',
      totalQuantity: 500,
      filledQuantity: 500,
      latestTime: TIGER_FIXTURE_NOW - 5 * DAY_MS,
    }),
  ];
}

export function tigerReads(): TigerReads {
  const asOf = TIGER_FIXTURE_NOW + 3_000;
  return {
    account: TIGER_ACCOUNT,
    readStartedAt: TIGER_FIXTURE_NOW,
    asOf,
    executionsFrom: asOf - 90 * DAY_MS,
    firstPositions: tigerPositions(),
    otherPositions: [],
    primeAssets: primeAssets(),
    secondPositions: tigerPositions(),
    filledOrders: tigerOrders(),
  };
}

export function accountRows(): Row[] {
  return [
    { account: TIGER_ACCOUNT, accountType: 'STANDARD', capability: 'RegTMargin', status: 'Funded' },
    { account: '99990002', accountType: 'STANDARD', capability: 'CASH', status: 'Funded' },
  ];
}

/**
 * A gateway reply as Tiger sends it: order ids are bare JSON numbers above 2^53, so a plain
 * JSON.parse would round them.
 */
export function gatewayReply(data: unknown, code = 0, message = 'success'): string {
  const json = JSON.stringify({ code, message, timestamp: TIGER_FIXTURE_NOW, data });
  return json.replace(/"id":"(\d+)"/g, '"id":$1');
}
