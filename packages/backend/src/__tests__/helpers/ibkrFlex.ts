/**
 * SYNTHETIC IBKR Activity Flex reports for tests. Every account id, ticker, quantity, price
 * and rate here is made up. The repo is public: never paste a real Flex report into a test.
 *
 * The shape follows the Phase 0 report structure (element names, attribute names, levels and
 * formats), recorded without values in docs/plans/2026-12-01-read-only-broker-connectors.md.
 */

type Row = Record<string, string>;

export interface FlexFixture {
  response: Row;
  statement: Row;
  account: Row;
  cash: Row[];
  positions: Row[];
  trades: Row[];
  rates: Row[];
  /** Raw XML added inside <FlexStatement>, for unknown-section tests. */
  extraSections?: string;
}

/** 12:00 US/Eastern the day after the report date: when a daily sync would run. */
export const FLEX_FIXTURE_NOW = Date.parse('2026-12-01T17:00:00.000Z');
const ACCOUNT = 'DU0000000';
const TO_DATE = '20261130';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function attrs(row: Row): string {
  return Object.entries(row)
    .map(([name, value]) => `${name}="${escapeXml(value)}"`)
    .join(' ');
}

function section(name: string, rowName: string, rows: Row[]): string {
  if (rows.length === 0) return `<${name} />`;
  return `<${name}>\n${rows.map((row) => `<${rowName} ${attrs(row)} />`).join('\n')}\n</${name}>`;
}

export function cashRow(currency: string, endingCash: string): Row {
  return {
    accountId: ACCOUNT,
    acctAlias: '',
    model: '',
    currency,
    levelOfDetail: currency === 'BASE_SUMMARY' ? 'BaseCurrency' : 'Currency',
    fromDate: '20251201',
    toDate: TO_DATE,
    startingCash: '0',
    endingCash,
    endingSettledCash: endingCash,
  };
}

export function positionRow(overrides: Row): Row {
  return {
    accountId: ACCOUNT,
    acctAlias: '',
    currency: 'USD',
    fxRateToBase: '1',
    assetCategory: 'STK',
    subCategory: 'COMMON',
    symbol: 'TEST',
    description: 'TEST & SONS HOLDINGS',
    conid: '101',
    listingExchange: 'NASDAQ',
    multiplier: '1',
    reportDate: TO_DATE,
    position: '20',
    markPrice: '50',
    positionValue: '1000',
    costBasisPrice: '41.125',
    side: 'Long',
    levelOfDetail: 'SUMMARY',
    ...overrides,
  };
}

export function tradeRow(overrides: Row): Row {
  return {
    accountId: ACCOUNT,
    acctAlias: '',
    currency: 'USD',
    assetCategory: 'STK',
    subCategory: 'COMMON',
    symbol: 'TEST',
    conid: '101',
    listingExchange: 'NASDAQ',
    tradeID: '9000001',
    multiplier: '1',
    reportDate: '20260615',
    dateTime: '20260615;103000',
    tradeDate: '20260615',
    transactionType: 'ExchTrade',
    quantity: '10',
    tradePrice: '40',
    buySell: 'BUY',
    ibExecID: '0000f00d.0001.01.01',
    levelOfDetail: 'EXECUTION',
    ...overrides,
  };
}

export function rateRow(reportDate: string, fromCurrency: string, rate: string, to = 'USD'): Row {
  return { reportDate, fromCurrency, toCurrency: to, rate };
}

/** A USD-base account: one US, one Tokyo and one Oslo stock, three cash currencies. */
export function fictionalFlexFixture(): FlexFixture {
  return {
    response: { queryName: 'Fictional read-only sync', type: 'AF' },
    statement: {
      accountId: ACCOUNT,
      fromDate: '20251201',
      toDate: TO_DATE,
      period: 'Last365CalendarDays',
      whenGenerated: '20261201;112034',
    },
    account: { accountId: ACCOUNT, currency: 'USD' },
    // 100 USD - 45,000 JPY × 0.0065 + 1,000 NOK × 0.09 = -102.5 USD
    cash: [
      cashRow('BASE_SUMMARY', '-102.5'),
      cashRow('JPY', '-45000'),
      cashRow('NOK', '1000'),
      cashRow('USD', '100'),
    ],
    positions: [
      positionRow({}),
      positionRow({
        currency: 'JPY',
        fxRateToBase: '0.0065',
        symbol: '9999.T',
        description: 'FICTIONAL TOKYO CO',
        conid: '202',
        listingExchange: 'TSEJ',
        position: '100',
        markPrice: '2500',
        positionValue: '250000',
        costBasisPrice: '2400.5',
      }),
      positionRow({
        currency: 'NOK',
        fxRateToBase: '0.09',
        symbol: 'FAKEO',
        description: 'FICTIONAL OSLO ASA',
        conid: '303',
        listingExchange: 'OSE',
        position: '30',
        markPrice: '12.34',
        positionValue: '370.2',
        costBasisPrice: '11',
      }),
    ],
    trades: [
      // An FX conversion: Flex lists it as a CASH trade. It is not a stock execution.
      tradeRow({
        assetCategory: 'CASH',
        subCategory: '',
        symbol: 'USD.JPY',
        conid: '9000099',
        listingExchange: '',
        tradeID: '9000002',
        dateTime: '20260616;030000',
        quantity: '-1000',
        buySell: 'SELL',
      }),
      tradeRow({}),
      // A Tokyo morning trade is the previous evening in US/Eastern.
      tradeRow({
        currency: 'JPY',
        symbol: '9999.T',
        conid: '202',
        listingExchange: 'TSEJ',
        tradeID: '9000003',
        reportDate: '20261127',
        dateTime: '20261126;200000',
        tradeDate: '20261127',
        quantity: '-50',
        tradePrice: '2550',
        buySell: 'SELL',
      }),
      tradeRow({
        currency: 'NOK',
        symbol: 'FAKEO',
        conid: '303',
        listingExchange: 'OSE',
        tradeID: '9000004',
        reportDate: '20260310',
        dateTime: '20260310;040500',
        tradeDate: '20260310',
        quantity: '30',
        tradePrice: '11',
      }),
    ],
    rates: [
      rateRow('20261127', 'JPY', '0.0070'),
      rateRow('20261127', 'NOK', '0.10'),
      rateRow(TO_DATE, 'EUR', '1.05'),
      rateRow(TO_DATE, 'JPY', '0.0065'),
      rateRow(TO_DATE, 'NOK', '0.09'),
    ],
  };
}

export function flexReportXml(fixture: FlexFixture): string {
  return [
    `<FlexQueryResponse ${attrs(fixture.response)}>`,
    '<FlexStatements count="1">',
    `<FlexStatement ${attrs(fixture.statement)}>`,
    `<AccountInformation ${attrs(fixture.account)} />`,
    section('CashReport', 'CashReportCurrency', fixture.cash),
    section('OpenPositions', 'OpenPosition', fixture.positions),
    section('Trades', 'Trade', fixture.trades),
    section('ConversionRates', 'ConversionRate', fixture.rates),
    fixture.extraSections ?? '',
    '</FlexStatement>',
    '</FlexStatements>',
    '</FlexQueryResponse>',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The fixture report with one change applied. */
export function flexReport(change: (fixture: FlexFixture) => void = () => {}): string {
  const fixture = fictionalFlexFixture();
  change(fixture);
  return flexReportXml(fixture);
}

/** A `<FlexStatementResponse>`: SendRequest success, or an error/status reply. */
export function flexStatusXml(status: 'Success' | 'Warn' | 'Fail', code = '', reference = '') {
  const body =
    status === 'Success'
      ? `<ReferenceCode>${reference}</ReferenceCode>\n<Url>https://example.invalid/GetStatement</Url>`
      : `<ErrorCode>${code}</ErrorCode>\n<ErrorMessage>Fictional message.</ErrorMessage>`;
  return `<FlexStatementResponse timestamp="01 December, 2026 11:20 AM EST">\n<Status>${status}</Status>\n${body}\n</FlexStatementResponse>`;
}
