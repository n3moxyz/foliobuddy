import { AppError } from '../../middleware/errorHandler.js';
import { ibkrVenue, requireIbkr } from '../ibkrCapture.js';
import { parseXml, type XmlElement } from './flexXml.js';
import { flexDateInstant, flexDateTimeInstant } from './flexTime.js';
import { parseBrokerSnapshot, type BrokerSnapshot } from './snapshot.js';

/**
 * Maps an IBKR Activity Flex report (XML) to a broker snapshot.
 * Field map and Phase 0 findings: docs/plans/2026-12-01-read-only-broker-connectors.md.
 *
 * Time rules. Flex writes dates as `yyyyMMdd` and times as `yyyyMMdd;HHmmss` in US/Eastern.
 * - `asOf` is 23:59:59 US/Eastern on the statement's `toDate`: a daily report holds the
 *   positions and cash at that day's close, and every trade it lists is at or before it.
 * - `readStartedAt` equals `asOf`. The data describes the close, not the moment we fetched
 *   it, so a sync saved after that close is newer than the report and makes it stale.
 * - `executionsFrom` is 00:00:00 US/Eastern on the statement's `fromDate`.
 * - Trade `dateTime` values convert from US/Eastern with the offset in force on that day.
 */

export type IbkrFlexFailure =
  | 'token-expired'
  | 'ip-changed'
  | 'token-invalid'
  | 'query-invalid'
  | 'rate-limited'
  | 'unavailable'
  | 'rejected'
  | 'unsupported';

/** Every Flex failure. Messages are fixed text: never a token, URL or broker value. */
export class IbkrFlexError extends AppError {
  readonly reason: IbkrFlexFailure;

  constructor(reason: IbkrFlexFailure, message: string, statusCode: number) {
    super(message, statusCode);
    this.name = 'IbkrFlexError';
    this.reason = reason;
  }
}

export const FLEX_REPORT_MESSAGES = {
  unreadable: 'The IBKR Flex report could not be read.',
  query:
    'Set up the IBKR Flex query as an Activity Flex Query in XML with only these sections: Account Information, Cash Report, Open Positions, Trades and Currency Rates.',
  account: 'The IBKR Flex query must cover exactly one account.',
  dateFormat:
    'Set the IBKR Flex query date format to yyyyMMdd, the time format to HHmmss and the date/time separator to ";".',
  period:
    'The IBKR Flex report must end on a closed day in the last 7 days. Set the query period to "Last 365 Calendar Days".',
  rates: 'The IBKR Flex report has no complete currency rates for its report date.',
  cash: 'The IBKR Flex cash report needs one base currency summary and one row for each currency.',
  cashTally:
    'IBKR currency cash does not tally with the base currency summary. The report is incomplete.',
  positionsLevel: 'Set Open Positions in the IBKR Flex query to the Summary level.',
  positionDate: 'An IBKR open position is not dated on the report date.',
  nonStock:
    'IBKR reports a holding that is not a stock. FolioBuddy syncs stocks only. Review your account.',
  short:
    'IBKR reports a short position. FolioBuddy syncs long stock holdings only. Review your account.',
  positionValue: 'IBKR quantity and market value differ.',
  tradesLevel: 'Set Trades in the IBKR Flex query to the Execution level only.',
  tradeSide:
    'IBKR reports a trade that FolioBuddy cannot read, such as a cancellation. Review your account.',
  tradeDate: 'An IBKR trade is dated after the report closes.',
} as const;

const SECTIONS = [
  'AccountInformation',
  'CashReport',
  'OpenPositions',
  'Trades',
  'ConversionRates',
] as const;
type Sections = Record<(typeof SECTIONS)[number], XmlElement>;
const isSection = (name: string) => (SECTIONS as readonly string[]).includes(name);

const HOUR_MS = 3_600_000;
/** A daily report older than this means the query period does not end on a recent day. */
const MAX_REPORT_AGE_MS = 7 * 24 * HOUR_MS;
const CLOCK_SKEW_MS = 5 * 60_000;
/**
 * Flex cash rows and currency rates come from one end-of-day run. In the Phase 0 report the
 * currency rows tallied with the base summary to 1e-13. So allow only printed rounding: 0.1 in
 * the base currency plus 0.01% of the gross foreign cash (rates print with 2 to 9 decimals).
 * A missing currency row moves the total by that row's whole value.
 */
const CASH_ABSOLUTE_TOLERANCE = 0.1;
const CASH_RELATIVE_TOLERANCE = 0.0001;
/** Same allowance as the Codex capture check: market value = quantity × mark price. */
const VALUE_ABSOLUTE_TOLERANCE = 1;
const VALUE_RELATIVE_TOLERANCE = 0.000001;

const CURRENCY = /^[A-Z]{3}$/;
const DECIMAL = /^-?\d{1,20}(?:\.\d{1,20})?$/;
const TRADE_ID = /^\d{1,30}$/;
const TICKER_CODE = /^[A-Z0-9.^-]{1,40}$/;

function unsupported(message: string): never {
  throw new IbkrFlexError('unsupported', message, 422);
}

function attr(
  element: XmlElement,
  name: string,
  message: string = FLEX_REPORT_MESSAGES.unreadable
) {
  const value = element.attributes.get(name);
  if (!value) unsupported(message);
  return value;
}

function decimal(element: XmlElement, name: string): number {
  const raw = attr(element, name);
  if (!DECIMAL.test(raw)) unsupported(FLEX_REPORT_MESSAGES.unreadable);
  const value = Number(raw);
  if (!Number.isFinite(value)) unsupported(FLEX_REPORT_MESSAGES.unreadable);
  return value;
}

function currencyAttr(element: XmlElement, name: string): string {
  const value = attr(element, name);
  if (!CURRENCY.test(value)) unsupported(FLEX_REPORT_MESSAGES.unreadable);
  return value;
}

function rows(section: XmlElement, rowName: string, message: string): XmlElement[] {
  if (section.children.some((child) => child.name !== rowName)) unsupported(message);
  return section.children;
}

function easternDate(value: string, at: 'start' | 'end'): number {
  return flexDateInstant(value, at) ?? unsupported(FLEX_REPORT_MESSAGES.dateFormat);
}

function easternDateTime(value: string): number {
  return flexDateTimeInstant(value) ?? unsupported(FLEX_REPORT_MESSAGES.dateFormat);
}

// ---- Report structure ------------------------------------------------------------------

function statementOf(root: XmlElement): XmlElement {
  if (root.name !== 'FlexQueryResponse' || root.attributes.get('type') !== 'AF')
    unsupported(FLEX_REPORT_MESSAGES.query);
  const [statements, ...extra] = root.children;
  if (
    extra.length ||
    statements?.name !== 'FlexStatements' ||
    statements.attributes.get('count') !== '1'
  )
    unsupported(FLEX_REPORT_MESSAGES.account);
  const [statement, ...more] = statements.children;
  if (more.length || statement?.name !== 'FlexStatement') unsupported(FLEX_REPORT_MESSAGES.account);
  return statement;
}

/** Every section must be present exactly once, and no other section may appear. */
function sectionsOf(statement: XmlElement): Sections {
  const found = new Map<string, XmlElement>();
  for (const child of statement.children) {
    if (!isSection(child.name) || found.has(child.name)) unsupported(FLEX_REPORT_MESSAGES.query);
    found.set(child.name, child);
  }
  if (found.size !== SECTIONS.length) unsupported(FLEX_REPORT_MESSAGES.query);
  return Object.fromEntries(found) as Sections;
}

function reportWindow(statement: XmlElement, now: number) {
  const toDate = attr(statement, 'toDate', FLEX_REPORT_MESSAGES.dateFormat);
  const fromDate = attr(statement, 'fromDate', FLEX_REPORT_MESSAGES.dateFormat);
  const executionsFrom = easternDate(fromDate, 'start');
  const asOf = easternDate(toDate, 'end');
  const generatedAt = easternDateTime(
    attr(statement, 'whenGenerated', FLEX_REPORT_MESSAGES.dateFormat)
  );
  // The report must cover only closed days, be generated before now and be recent.
  if (
    executionsFrom > asOf ||
    generatedAt <= asOf ||
    generatedAt > now + CLOCK_SKEW_MS ||
    asOf < now - MAX_REPORT_AGE_MS
  )
    unsupported(FLEX_REPORT_MESSAGES.period);
  return { toDate, asOf, executionsFrom };
}

// ---- Cash ------------------------------------------------------------------------------

/** Rates to the base currency on the report date only. Other days' rows are skipped unread. */
function reportDateRates(section: XmlElement, toDate: string, base: string) {
  const rates = new Map<string, number>([[base, 1]]);
  for (const row of rows(section, 'ConversionRate', FLEX_REPORT_MESSAGES.query)) {
    if (row.attributes.get('reportDate') !== toDate) continue;
    const from = currencyAttr(row, 'fromCurrency');
    const rate = decimal(row, 'rate');
    const duplicate = from === base ? rate !== 1 : rates.has(from);
    if (attr(row, 'toCurrency') !== base || !(rate > 0) || duplicate)
      unsupported(FLEX_REPORT_MESSAGES.rates);
    rates.set(from, rate);
  }
  return rates;
}

function flexCash(section: XmlElement, toDate: string, base: string, rates: Map<string, number>) {
  let summary: number | undefined;
  const balances: Array<{ currency: string; cashBalance: number; rateToBase: number }> = [];
  for (const row of rows(section, 'CashReportCurrency', FLEX_REPORT_MESSAGES.cash)) {
    if (attr(row, 'toDate') !== toDate) unsupported(FLEX_REPORT_MESSAGES.cash);
    const currency = attr(row, 'currency');
    const endingCash = decimal(row, 'endingCash');
    if (currency === 'BASE_SUMMARY') {
      if (summary !== undefined || attr(row, 'levelOfDetail') !== 'BaseCurrency')
        unsupported(FLEX_REPORT_MESSAGES.cash);
      summary = endingCash;
      continue;
    }
    if (
      attr(row, 'levelOfDetail') !== 'Currency' ||
      !CURRENCY.test(currency) ||
      balances.some((b) => b.currency === currency)
    )
      unsupported(FLEX_REPORT_MESSAGES.cash);
    const rateToBase = rates.get(currency);
    if (rateToBase === undefined) unsupported(FLEX_REPORT_MESSAGES.rates);
    balances.push({ currency, cashBalance: endingCash, rateToBase });
  }
  if (summary === undefined) unsupported(FLEX_REPORT_MESSAGES.cash);

  const total = balances.reduce((sum, b) => sum + b.cashBalance * b.rateToBase, 0);
  const foreignGross = balances
    .filter((b) => b.currency !== base)
    .reduce((sum, b) => sum + Math.abs(b.cashBalance * b.rateToBase), 0);
  const tolerance = CASH_ABSOLUTE_TOLERANCE + foreignGross * CASH_RELATIVE_TOLERANCE;
  if (!Number.isFinite(total + foreignGross) || Math.abs(total - summary) > tolerance)
    unsupported(FLEX_REPORT_MESSAGES.cashTally);

  const usdToBase = rates.get('USD');
  if (usdToBase === undefined) unsupported(FLEX_REPORT_MESSAGES.rates);
  return {
    baseCurrency: base,
    baseCash: summary,
    baseToUsd: 1 / usdToBase,
    netCashUsd: summary / usdToBase,
    balances: balances.map((b) => ({
      currency: b.currency,
      cashBalance: b.cashBalance,
      fxRateToUsd: b.rateToBase / usdToBase,
    })),
  };
}

// ---- Holdings and executions -----------------------------------------------------------

function stripSuffix(symbol: string, suffix: string): string {
  return suffix && symbol.endsWith(suffix) ? symbol.slice(0, -suffix.length) : symbol;
}

/**
 * Flex writes some tickers with a Yahoo-style suffix (for example `7203.T`) and others
 * without. Strip the venue's suffix if present, then add it back, so both forms map to one
 * Yahoo symbol. Unsupported venues fail like the Codex path (409).
 */
function flexYahooSymbol(symbol: string, exchange: string, currency: string): string {
  const venue = ibkrVenue(exchange);
  requireIbkr(venue && venue.currency === currency, 'IBKR exchange/currency needs review');
  const code = stripSuffix(symbol, venue.suffix);
  requireIbkr(
    TICKER_CODE.test(code) && !(venue.suffix && code.includes('.')),
    'IBKR instrument description needs a verified exchange ticker'
  );
  return code + venue.suffix;
}

/** Reconciliation matches executions by the broker code without a Yahoo suffix. */
function executionSymbol(symbol: string, exchange: string): string {
  const suffix = ibkrVenue(exchange)?.suffix;
  return suffix ? stripSuffix(symbol, suffix) : symbol;
}

function flexHoldings(section: XmlElement, toDate: string) {
  return rows(section, 'OpenPosition', FLEX_REPORT_MESSAGES.positionsLevel).flatMap((row) => {
    if (attr(row, 'levelOfDetail') !== 'SUMMARY') unsupported(FLEX_REPORT_MESSAGES.positionsLevel);
    if (attr(row, 'assetCategory') !== 'STK' || decimal(row, 'multiplier') !== 1)
      unsupported(FLEX_REPORT_MESSAGES.nonStock);
    if (attr(row, 'reportDate') !== toDate) unsupported(FLEX_REPORT_MESSAGES.positionDate);
    const quantity = decimal(row, 'position');
    if (quantity < 0) unsupported(FLEX_REPORT_MESSAGES.short);
    // Closed rows carry no information. Reconciliation closes holdings only with executions.
    if (quantity === 0) return [];
    const marketValue = decimal(row, 'positionValue');
    const expectedValue = quantity * decimal(row, 'markPrice');
    const allowed = Math.max(
      VALUE_ABSOLUTE_TOLERANCE,
      Math.abs(expectedValue) * VALUE_RELATIVE_TOLERANCE
    );
    if (!(Math.abs(marketValue - expectedValue) <= allowed))
      unsupported(FLEX_REPORT_MESSAGES.positionValue);
    const currency = currencyAttr(row, 'currency');
    const instrumentId = attr(row, 'conid');
    if (!/^\d{1,10}$/.test(instrumentId)) unsupported(FLEX_REPORT_MESSAGES.unreadable);
    return [
      {
        instrumentId: Number(instrumentId),
        yahooSymbol: flexYahooSymbol(attr(row, 'symbol'), attr(row, 'listingExchange'), currency),
        currency,
        quantity,
        avgCostNative: decimal(row, 'costBasisPrice'),
        assetClass: 'STK' as const,
      },
    ];
  });
}

function flexExecutions(section: XmlElement, asOf: number) {
  const executions: BrokerSnapshot['executions'] = [];
  for (const row of rows(section, 'Trade', FLEX_REPORT_MESSAGES.tradesLevel)) {
    // CASH rows are FX conversions. Other non-stock trades cannot change a stock holding,
    // and reconciliation uses executions only as evidence to close stock holdings.
    if (attr(row, 'assetCategory') !== 'STK') continue;
    if (attr(row, 'levelOfDetail') !== 'EXECUTION') unsupported(FLEX_REPORT_MESSAGES.tradesLevel);
    const side = attr(row, 'buySell');
    const signed = decimal(row, 'quantity');
    if (side !== 'BUY' && side !== 'SELL') unsupported(FLEX_REPORT_MESSAGES.tradeSide);
    if (side === 'BUY' ? !(signed > 0) : !(signed < 0)) unsupported(FLEX_REPORT_MESSAGES.tradeSide);
    const date = easternDateTime(attr(row, 'dateTime', FLEX_REPORT_MESSAGES.dateFormat));
    if (date > asOf) unsupported(FLEX_REPORT_MESSAGES.tradeDate);
    const id = attr(row, 'tradeID');
    if (!TRADE_ID.test(id)) unsupported(FLEX_REPORT_MESSAGES.unreadable);
    executions.push({
      id,
      symbol: executionSymbol(attr(row, 'symbol'), row.attributes.get('listingExchange') ?? ''),
      currency: currencyAttr(row, 'currency'),
      side,
      quantity: Math.abs(signed),
      date: new Date(date).toISOString(),
    });
  }
  return executions;
}

function readReport(xml: string): XmlElement {
  try {
    return parseXml(xml);
  } catch {
    return unsupported(FLEX_REPORT_MESSAGES.unreadable);
  }
}

/**
 * Turns an Activity Flex report into a validated broker snapshot. Fails closed (422) on any
 * section, level, asset class or value it does not expect. `now` sets the freshness check.
 */
export function ibkrFlexReportSnapshot(
  report: string | XmlElement,
  now: number = Date.now()
): BrokerSnapshot {
  const statement = statementOf(typeof report === 'string' ? readReport(report) : report);
  const sections = sectionsOf(statement);
  const { toDate, asOf, executionsFrom } = reportWindow(statement, now);
  // Both elements name the account. They must agree, so one report describes one account.
  const accountId = attr(statement, 'accountId', FLEX_REPORT_MESSAGES.account);
  if (sections.AccountInformation.attributes.get('accountId') !== accountId)
    unsupported(FLEX_REPORT_MESSAGES.account);
  const base = currencyAttr(sections.AccountInformation, 'currency');
  const rates = reportDateRates(sections.ConversionRates, toDate, base);
  const asOfIso = new Date(asOf).toISOString();
  return parseBrokerSnapshot({
    version: 1,
    source: 'ibkr-flex',
    storageLocation: 'IBKR',
    readStartedAt: asOfIso,
    asOf: asOfIso,
    holdings: flexHoldings(sections.OpenPositions, toDate),
    cash: flexCash(sections.CashReport, toDate, base, rates),
    executions: flexExecutions(sections.Trades, asOf),
    executionsFrom: new Date(executionsFrom).toISOString(),
    // Only the last 4 characters leave this function. The credential store binds to them.
    accountRef: accountId.slice(-4),
  } satisfies BrokerSnapshot);
}
