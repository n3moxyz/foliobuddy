import { z } from 'zod';
import { AppError } from '../../middleware/errorHandler.js';
import { ibkrVenue } from '../ibkrCapture.js';
import { parseBrokerSnapshot, type BrokerSnapshot } from './snapshot.js';

/**
 * Maps Tiger OAuth2 gateway replies to a broker snapshot. Every check fails closed (422).
 * Field names and Phase 0 findings: docs/plans/2026-12-01-read-only-broker-connectors.md.
 *
 * Tiger data is live, so the connector reads positions twice, around the account assets:
 * - `readStartedAt` is when the first positions read started. `asOf` is when the second ended.
 * - Both reads must show the same holdings, so cash and holdings come from one moment.
 * - Each non-stock asset class is read on its own and must hold nothing. Tiger keeps signs in
 *   segment totals, so offsetting long and short options could cancel out of a tally.
 * - Executions are filled orders from the 90 days before `asOf`. Fills after `asOf` are left
 *   out, because the holdings do not show them yet.
 */

export type TigerOAuthFailure =
  | 'token-expired'
  | 'token-invalid'
  | 'not-read-only'
  | 'forbidden'
  | 'account'
  | 'rate-limited'
  | 'unavailable'
  | 'rejected'
  | 'unsupported'
  | 'changed'
  // Device login only: the owner refused on Tiger's site, or the login code ran out.
  | 'denied'
  | 'login-expired';

/** Every Tiger failure. Messages are fixed text: never a token, account id or broker value. */
export class TigerOAuthError extends AppError {
  readonly reason: TigerOAuthFailure;

  constructor(reason: TigerOAuthFailure, message: string, statusCode: number) {
    super(message, statusCode);
    this.name = 'TigerOAuthError';
    this.reason = reason;
  }
}

export const TIGER_SNAPSHOT_MESSAGES = {
  unreadable: 'The Tiger reply could not be read.',
  nonStock:
    'Tiger reports a holding that is not a stock. FolioBuddy syncs stocks only. Review your account.',
  short:
    'Tiger reports a short position. FolioBuddy syncs long stock holdings only. Review your account.',
  market:
    'Tiger reports a holding on a market or in a currency FolioBuddy does not sync. FolioBuddy syncs US and Singapore stocks only.',
  symbol: 'Tiger reports a ticker FolioBuddy cannot map to a verified exchange ticker.',
  contract: 'Tiger reports a contract id FolioBuddy cannot store.',
  positionValue: 'Tiger quantity and market value differ.',
  changed: 'Tiger holdings changed while FolioBuddy read them. Sync again.',
  segments:
    'Tiger reports assets outside the securities segment. FolioBuddy syncs stocks and cash only. Review your account.',
  rates: 'Tiger reports no exchange rate for a currency the account holds.',
  cashTally: 'Tiger currency cash does not tally with the account total. The reply is incomplete.',
  securitiesTally:
    'Tiger holdings do not tally with the account total. The account may hold something other than stocks.',
  orderSide: 'Tiger reports a filled order FolioBuddy cannot read. Review your account.',
} as const;

const M = TIGER_SNAPSHOT_MESSAGES;
const HOUR_MS = 3_600_000;
const INT32_MAX = 2_147_483_647; // BrokerSnapshot.instrumentId fits a 32-bit Int column
const SECURITIES_SEGMENT = 'S';
/** Below this, a segment amount counts as zero (Tiger prints 2-decimal amounts). */
const ZERO_AMOUNT = 0.01;
/** Same allowances as the Codex capture check. Tiger values are live, like Codex reads. */
const VALUE_ABSOLUTE_TOLERANCE = 1;
const VALUE_RELATIVE_TOLERANCE = 0.000001;
const TALLY_ABSOLUTE_TOLERANCE = 1;
const CASH_ABSOLUTE_TOLERANCE = 0.1;
/** Prices and FX rates move between reads, and Tiger's docs show rates with 3 digits. */
const TALLY_RELATIVE_TOLERANCE = 0.01;

/**
 * Tiger market → the IBKR venue with the same currency and Yahoo suffix, so both brokers map
 * tickers through one table (`ibkrVenue`). Every IBKR US venue is USD with no suffix.
 */
const TIGER_MARKET_VENUES: Readonly<Record<string, string>> = { US: 'NYSE', SG: 'SGX' };

const CURRENCY = /^[A-Z]{3}$/;
/** Tiger writes class shares with a dot (Yahoo uses a dash). Refuse them until verified. */
const HOLDING_SYMBOL = /^[A-Z0-9]{1,12}$/;
const ORDER_SYMBOL = /^[A-Z0-9.^-]{1,40}$/;

const finite = z.number().finite();
/** Tiger account ids are digit strings. Accept a number too, and compare as text. */
const accountId = z.union([z.string().max(40), z.number().int().nonnegative()]).transform(String);

const positionSchema = z.object({
  account: accountId,
  contractId: z.number(),
  symbol: z.string().max(40),
  market: z.string().max(10),
  currency: z.string().max(10),
  secType: z.string().max(20),
  multiplier: finite,
  /** The real quantity. `position` and `positionScale` are deprecated. */
  positionQty: finite,
  /** Average-cost basis, as FolioBuddy keeps it. `averageCost` is first-in, first-out. */
  averageCostByAverage: finite,
  latestPrice: finite,
  marketValue: finite,
});
const positionsSchema = z.array(positionSchema).max(200);
type TigerPosition = z.infer<typeof positionSchema>;
/** Rows from the non-stock position reads. Only their account and quantity matter. */
const otherPositionsSchema = z
  .array(z.object({ account: accountId, positionQty: finite }))
  .max(1000);

const segmentSchema = z.object({
  category: z.string().max(10),
  currency: z.string().max(10),
  cashBalance: finite,
  grossPositionValue: finite,
  currencyAssets: z
    .array(
      z.object({
        currency: z.string().max(10),
        cashBalance: finite,
        /** This currency → the segment's base currency. Tiger omits it on some rows. */
        forexRate: finite.nullish(),
      })
    )
    .max(40)
    .nullish(),
});
const primeAssetsSchema = z.object({
  accountId,
  segments: z.array(segmentSchema).min(1).max(10),
});
type TigerSegment = z.infer<typeof segmentSchema>;

const orderSchema = z.object({
  /** Global order id. Above 2^53, so the connector reads it as text. */
  id: z.string().regex(/^\d{1,30}$/),
  account: accountId,
  symbol: z.string().max(40),
  currency: z.string().max(10),
  secType: z.string().max(20),
  action: z.string().max(20),
  filledQuantity: finite.min(0),
  filledQuantityScale: z.number().int().min(0).max(8).nullish(),
  /** Time of the latest fill, in milliseconds. */
  latestTime: z.number().int().positive(),
});
const ordersSchema = z.array(orderSchema).max(2000);

/** What the connector read, in order. Items are the gateway's `data.items`, unparsed. */
export interface TigerReads {
  account: string;
  readStartedAt: number;
  asOf: number;
  executionsFrom: number;
  firstPositions: unknown;
  /** Every row from the non-stock position reads (options, warrants, futures, funds…). */
  otherPositions: unknown;
  primeAssets: unknown;
  secondPositions: unknown;
  filledOrders: unknown;
}

function unsupported(message: string): never {
  throw new TigerOAuthError('unsupported', message, 422);
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : unsupported(M.unreadable);
}

function close(a: number, b: number, absolute: number, relative: number): boolean {
  return Math.abs(a - b) <= Math.max(absolute, Math.abs(b) * relative);
}

// ---- Holdings --------------------------------------------------------------------------

function tigerYahooSymbol(position: TigerPosition): string {
  const alias = Object.prototype.hasOwnProperty.call(TIGER_MARKET_VENUES, position.market)
    ? TIGER_MARKET_VENUES[position.market]
    : undefined;
  const venue = alias === undefined ? undefined : ibkrVenue(alias);
  if (!venue || venue.currency !== position.currency) unsupported(M.market);
  if (!HOLDING_SYMBOL.test(position.symbol)) unsupported(M.symbol);
  return position.symbol + venue.suffix;
}

/** Stock rows only, long only. Closed (zero) rows are left out. */
function tigerHoldings(positions: TigerPosition[]): BrokerSnapshot['holdings'] {
  return positions.flatMap((position) => {
    if (position.secType !== 'STK' || position.multiplier !== 1) unsupported(M.nonStock);
    if (position.positionQty < 0) unsupported(M.short);
    if (position.positionQty === 0) return [];
    const { contractId } = position;
    if (!Number.isInteger(contractId) || contractId < 1 || contractId > INT32_MAX)
      unsupported(M.contract);
    const expectedValue = position.positionQty * position.latestPrice;
    if (
      !close(
        position.marketValue,
        expectedValue,
        VALUE_ABSOLUTE_TOLERANCE,
        VALUE_RELATIVE_TOLERANCE
      )
    )
      unsupported(M.positionValue);
    if (position.averageCostByAverage < 0) unsupported(M.unreadable);
    return [
      {
        instrumentId: contractId,
        yahooSymbol: tigerYahooSymbol(position),
        currency: position.currency,
        quantity: position.positionQty,
        avgCostNative: position.averageCostByAverage,
        assetClass: 'STK' as const,
      },
    ];
  });
}

/** Both reads must list the same contracts, quantities and costs, in any order. */
function sameHoldings(first: TigerPosition[], second: TigerPosition[]): boolean {
  const key = (positions: TigerPosition[]) =>
    positions
      .filter((p) => p.positionQty !== 0)
      .map((p) =>
        JSON.stringify([
          p.contractId,
          p.symbol,
          p.market,
          p.currency,
          p.secType,
          p.multiplier,
          p.positionQty,
          p.averageCostByAverage,
        ])
      )
      .sort()
      .join('\n');
  return key(first) === key(second);
}

// ---- Cash ------------------------------------------------------------------------------

/**
 * The securities segment, after checking that every other segment (funds, futures, digital
 * currency) holds no cash and no positions. Tiger does not document that one segment's cash
 * includes another's, so cash anywhere else would be left out of the snapshot.
 */
function securitiesSegment(segments: TigerSegment[]): TigerSegment {
  const securities = segments.filter((s) => s.category === SECURITIES_SEGMENT);
  if (securities.length !== 1) unsupported(M.unreadable);
  const [segment] = securities;
  for (const other of segments)
    if (
      other !== segment &&
      (Math.abs(other.grossPositionValue) >= ZERO_AMOUNT ||
        Math.abs(other.cashBalance) >= ZERO_AMOUNT)
    )
      unsupported(M.segments);
  return segment;
}

/** Currency → rate to the segment's base currency. Zero-cash rows without a rate are skipped. */
function baseRates(segment: TigerSegment, base: string) {
  const rates = new Map<string, number>([[base, 1]]);
  const balances: Array<{ currency: string; cashBalance: number; rateToBase: number }> = [];
  for (const row of segment.currencyAssets ?? []) {
    if (!CURRENCY.test(row.currency) || balances.some((b) => b.currency === row.currency))
      unsupported(M.unreadable);
    const rate = row.forexRate ?? (row.currency === base ? 1 : undefined);
    if (rate === undefined) {
      if (row.cashBalance !== 0) unsupported(M.rates);
      continue;
    }
    if (!(rate > 0) || (row.currency === base && rate !== 1)) unsupported(M.rates);
    rates.set(row.currency, rate);
    balances.push({ currency: row.currency, cashBalance: row.cashBalance, rateToBase: rate });
  }
  return { rates, balances };
}

function tigerCash(
  segment: TigerSegment,
  base: string,
  balances: Array<{ currency: string; cashBalance: number; rateToBase: number }>,
  rates: Map<string, number>
): BrokerSnapshot['cash'] {
  const total = balances.reduce((sum, b) => sum + b.cashBalance * b.rateToBase, 0);
  // Gross foreign cash: offsetting cash and debt can make net cash near zero.
  const foreignGross = balances
    .filter((b) => b.currency !== base)
    .reduce((sum, b) => sum + Math.abs(b.cashBalance * b.rateToBase), 0);
  const tolerance = CASH_ABSOLUTE_TOLERANCE + foreignGross * TALLY_RELATIVE_TOLERANCE;
  if (!Number.isFinite(total + foreignGross) || Math.abs(total - segment.cashBalance) > tolerance)
    unsupported(M.cashTally);

  const usdToBase = rates.get('USD');
  if (usdToBase === undefined) unsupported(M.rates);
  return {
    baseCurrency: base,
    baseCash: segment.cashBalance,
    baseToUsd: 1 / usdToBase,
    netCashUsd: segment.cashBalance / usdToBase,
    balances: balances.map((b) => ({
      currency: b.currency,
      cashBalance: b.cashBalance,
      fxRateToUsd: b.rateToBase / usdToBase,
    })),
  };
}

/** Stock market value in the base currency must match the securities segment's gross value. */
function checkSecuritiesTally(
  positions: TigerPosition[],
  segment: TigerSegment,
  rates: Map<string, number>
) {
  const gross = positions.reduce((sum, p) => {
    if (p.positionQty === 0) return sum;
    const rate = rates.get(p.currency);
    if (rate === undefined) unsupported(M.rates);
    return sum + p.marketValue * rate;
  }, 0);
  if (
    !Number.isFinite(gross) ||
    !close(gross, segment.grossPositionValue, TALLY_ABSOLUTE_TOLERANCE, TALLY_RELATIVE_TOLERANCE)
  )
    unsupported(M.securitiesTally);
}

// ---- Executions ------------------------------------------------------------------------

function tigerExecutions(
  orders: z.infer<typeof ordersSchema>,
  reads: TigerReads
): BrokerSnapshot['executions'] {
  const executions: BrokerSnapshot['executions'] = [];
  for (const order of orders) {
    if (order.account !== reads.account) unsupported(M.unreadable);
    // The connector asks for stock orders only. Others cannot change a stock holding.
    if (order.secType !== 'STK') continue;
    const quantity = order.filledQuantity / 10 ** (order.filledQuantityScale ?? 0);
    if (quantity === 0) continue;
    if (order.action !== 'BUY' && order.action !== 'SELL') unsupported(M.orderSide);
    // A fill after the second positions read is not in the holdings yet.
    if (order.latestTime > reads.asOf || order.latestTime < reads.executionsFrom) continue;
    if (!ORDER_SYMBOL.test(order.symbol) || !CURRENCY.test(order.currency))
      unsupported(M.unreadable);
    executions.push({
      id: order.id,
      symbol: order.symbol,
      currency: order.currency,
      side: order.action,
      quantity,
      date: new Date(order.latestTime).toISOString(),
    });
  }
  return executions;
}

function checkWindow(reads: TigerReads) {
  const { readStartedAt, asOf, executionsFrom } = reads;
  if (
    ![readStartedAt, asOf, executionsFrom].every(Number.isFinite) ||
    readStartedAt > asOf ||
    executionsFrom > readStartedAt ||
    asOf - readStartedAt > HOUR_MS
  )
    unsupported(M.unreadable);
}

/**
 * Turns what the connector read from Tiger into a validated broker snapshot. Fails closed
 * (422) on any account, segment, asset class, market or value it does not expect.
 */
export function tigerSnapshot(reads: TigerReads): BrokerSnapshot {
  checkWindow(reads);
  const first = parse(positionsSchema, reads.firstPositions);
  const others = parse(otherPositionsSchema, reads.otherPositions);
  const second = parse(positionsSchema, reads.secondPositions);
  const assets = parse(primeAssetsSchema, reads.primeAssets);
  const orders = parse(ordersSchema, reads.filledOrders);
  if (
    assets.accountId !== reads.account ||
    [...first, ...others, ...second].some((p) => p.account !== reads.account)
  )
    unsupported(M.unreadable);
  // Any open non-stock row, long or short. Closed (zero) rows carry nothing.
  if (others.some((p) => p.positionQty !== 0)) unsupported(M.nonStock);

  const holdings = tigerHoldings(second);
  if (!sameHoldings(first, second)) throw new TigerOAuthError('changed', M.changed, 409);

  const segment = securitiesSegment(assets.segments);
  const base = segment.currency;
  if (!CURRENCY.test(base)) unsupported(M.unreadable);
  const { rates, balances } = baseRates(segment, base);
  checkSecuritiesTally(second, segment, rates);

  return parseBrokerSnapshot({
    version: 1,
    source: 'tiger-oauth',
    storageLocation: 'Tiger',
    readStartedAt: new Date(reads.readStartedAt).toISOString(),
    asOf: new Date(reads.asOf).toISOString(),
    holdings,
    cash: tigerCash(segment, base, balances, rates),
    executions: tigerExecutions(orders, reads),
    executionsFrom: new Date(reads.executionsFrom).toISOString(),
    // A saved credential binds to these 4 characters and refuses any other account.
    accountRef: reads.account.slice(-4),
  } satisfies BrokerSnapshot);
}
