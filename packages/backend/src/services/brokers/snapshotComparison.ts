import type { BrokerSnapshot } from './snapshot.js';

/**
 * Phase 2 step 3 of docs/plans/2026-12-01-read-only-broker-connectors.md: compares an IBKR
 * Flex snapshot with a Codex snapshot of the same account. It applies nothing.
 *
 * The two reads are hours apart, and each holds exactly the trades in its own list. So the
 * trades only one read lists must account for every quantity difference. A difference they
 * account for is "explained". The 3-day check passes when no daily comparison has an
 * unexplained one.
 *
 * Average cost differences are listed but always explained. FolioBuddy takes cost from the
 * statement (statementCosts.ts), and the live average differs from it once a company pays
 * capital back.
 */

export const COMPARISON_RESULTS = ['match', 'explained', 'differs'] as const;
export type ComparisonResult = (typeof COMPARISON_RESULTS)[number];
export type ComparedSide = 'flex' | 'codex';

/** Same tolerance as reconciliation (ibkrSyncService.ts). */
export const QUANTITY_TOLERANCE = 0.000001;
/** Flex and the live API round average cost differently. A wider gap counts. */
const AVG_COST_TOLERANCE = 0.001;
const CASH_ABSOLUTE_TOLERANCE = 0.01;
const CASH_RELATIVE_TOLERANCE = 0.000001;
/** The two APIs can stamp one fill a few seconds apart. */
export const EXECUTION_TIME_TOLERANCE_MS = 120_000;
/** Codex reads 90 days of trades when it names no start. One day of margin. */
export const CODEX_DEFAULT_COVERAGE_MS = 89 * 86_400_000;
/**
 * The Flex report closes at 23:59:59 ET, but IBKR dates a Tokyo or Seoul fill from 19:00 ET
 * on the next trade date. So Flex may rightly lack any fill in its last 5 hours.
 */
export const FLEX_NEXT_DAY_MARGIN_MS = 5 * 3_600_000;
/** Each list keeps at most this many rows. The counts stay complete. */
export const MAX_LISTED_DIFFERENCES = 50;
/** Yahoo suffixes of the IBKR venues (ibkrCapture.ts). Executions carry the bare code. */
export const VENUE_SUFFIX = /\.(KS|KQ|T|OL|SI|TW)$/;

export interface HoldingDifference {
  /** Null for `trades`: trades in a stock that neither read holds. */
  instrumentId: number | null;
  symbol: string;
  currency: string;
  field: 'quantity' | 'avgCost' | 'identity' | 'trades';
  flex: number | string | null;
  codex: number | string | null;
  /** How much more Flex should hold than Codex, from the trades only one read lists. */
  tradesBetween: number;
  explained: boolean;
}

export interface CashDifference {
  currency: string;
  flex: number | null;
  codex: number | null;
  explained: boolean;
}

export interface ExecutionDifference {
  /** The read that has this execution. The other read lacks it. */
  onlyIn: ComparedSide;
  symbol: string;
  currency: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  date: string;
}

export interface SnapshotComparison {
  version: 1;
  result: ComparisonResult;
  flexAsOf: string;
  codexAsOf: string;
  /** Trades only one read lists, where that is expected. They explain differences. */
  tradesBetween: number;
  compared: { holdings: number; currencies: number; executions: number };
  counts: { holdings: number; cash: number; executions: number; unexplained: number };
  holdings: HoldingDifference[];
  cash: CashDifference[];
  executions: ExecutionDifference[];
}

type Execution = BrokerSnapshot['executions'][number];
type Holding = BrokerSnapshot['holdings'][number];

const executionCode = (holding: Holding) => holding.yahooSymbol.replace(VENUE_SUFFIX, '');
const signed = (e: Execution) => (e.side === 'BUY' ? e.quantity : -e.quantity);
const time = (iso: string) => Date.parse(iso);
const tradeKey = (symbol: string, currency: string) => JSON.stringify([symbol, currency]);

function sameFill(a: Execution, b: Execution): boolean {
  return (
    a.symbol === b.symbol &&
    a.currency === b.currency &&
    a.side === b.side &&
    Math.abs(a.quantity - b.quantity) <= QUANTITY_TOLERANCE &&
    Math.abs(time(a.date) - time(b.date)) <= EXECUTION_TIME_TOLERANCE_MS
  );
}

/**
 * Pairs the two execution lists in full, by id first, then by fill. The two APIs may number
 * executions differently. Pairing the full lists, not a window, keeps a fill whose two
 * copies are stamped on either side of a window edge from showing up as two unpaired ones.
 */
function pairExecutions(flex: BrokerSnapshot, codex: BrokerSnapshot) {
  const codexOnly = [...codex.executions];
  // Keeps the Flex executions that find no partner, and removes each partner it uses.
  const unpaired = (list: Execution[], pairs: (c: Execution, f: Execution) => boolean) =>
    list.filter((f) => {
      const index = codexOnly.findIndex((c) => pairs(c, f));
      if (index !== -1) codexOnly.splice(index, 1);
      return index === -1;
    });
  const flexOnly = unpaired(
    unpaired(flex.executions, (c, f) => c.id === f.id && sameFill(c, f)),
    sameFill
  );
  return { flexOnly, codexOnly };
}

/**
 * The times both execution lists are complete for. Before `from`, one list may lack a trade
 * that both reads already hold. After `to`, a trade can belong to only one read: the later
 * read, or a fill that IBKR dates on the day after the Flex report.
 */
function sharedCoverage(flex: BrokerSnapshot, codex: BrokerSnapshot) {
  const codexFrom = codex.executionsFrom
    ? time(codex.executionsFrom)
    : time(codex.readStartedAt) - CODEX_DEFAULT_COVERAGE_MS;
  const from = Math.max(time(flex.executionsFrom ?? flex.readStartedAt), codexFrom);
  const to = Math.min(time(flex.asOf) - FLEX_NEXT_DAY_MARGIN_MS, time(codex.asOf));
  return { from: from + EXECUTION_TIME_TOLERANCE_MS, to: to - EXECUTION_TIME_TOLERANCE_MS };
}

/**
 * Each read holds exactly the trades in its own list. So the trades only one read lists,
 * from the start of shared coverage on, must account for every quantity difference.
 * `net` is the quantity they put in Flex and not in Codex, per ticker and currency.
 */
function unpairedTrades(flex: BrokerSnapshot, codex: BrokerSnapshot) {
  const coverage = sharedCoverage(flex, codex);
  const { flexOnly, codexOnly } = pairExecutions(flex, codex);
  const counted = (e: Execution) => time(e.date) >= coverage.from;
  const inShared = (e: Execution) => counted(e) && time(e.date) <= coverage.to;
  const net = new Map<string, { symbol: string; currency: string; net: number }>();
  const add = (e: Execution, sign: number) => {
    const key = tradeKey(e.symbol, e.currency);
    const group = net.get(key) ?? { symbol: e.symbol, currency: e.currency, net: 0 };
    net.set(key, { ...group, net: group.net + sign * signed(e) });
  };
  flexOnly.filter(counted).forEach((e) => add(e, 1));
  codexOnly.filter(counted).forEach((e) => add(e, -1));
  const listed = (onlyIn: ComparedSide) => (e: Execution) => ({
    onlyIn,
    symbol: e.symbol,
    currency: e.currency,
    side: e.side,
    quantity: e.quantity,
    date: e.date,
  });
  const expected = (e: Execution) => counted(e) && !inShared(e);
  return {
    net,
    /** Trades only one read lists that it may rightly be alone in listing. */
    between: flexOnly.filter(expected).length + codexOnly.filter(expected).length,
    /** Trades both reads cover that only one lists. Always unexplained. */
    missing: [
      ...flexOnly.filter(inShared).map(listed('flex')),
      ...codexOnly.filter(inShared).map(listed('codex')),
    ].sort((a, b) => time(a.date) - time(b.date)),
    paired: flex.executions.length - flexOnly.length,
  };
}

type Trades = ReturnType<typeof unpairedTrades>;

function holdingDifferences(
  flex: BrokerSnapshot,
  codex: BrokerSnapshot,
  trades: Trades
): HoldingDifference[] {
  const flexById = new Map(flex.holdings.map((h) => [h.instrumentId, h]));
  const codexById = new Map(codex.holdings.map((h) => [h.instrumentId, h]));
  const ids = [...new Set([...flexById.keys(), ...codexById.keys()])].sort((a, b) => a - b);
  const used = new Set<string>();
  const rows = ids.flatMap((id) => {
    const f = flexById.get(id);
    const c = codexById.get(id);
    const known = (f ?? c)!;
    const key = tradeKey(executionCode(known), known.currency);
    used.add(key);
    const net = trades.net.get(key)?.net ?? 0;
    const base = {
      instrumentId: id,
      symbol: known.yahooSymbol,
      currency: known.currency,
      tradesBetween: net,
    };
    if (f && c && (f.yahooSymbol !== c.yahooSymbol || f.currency !== c.currency))
      return [
        {
          ...base,
          field: 'identity' as const,
          flex: `${f.yahooSymbol} ${f.currency}`,
          codex: `${c.yahooSymbol} ${c.currency}`,
          explained: false,
        },
      ];
    const out: HoldingDifference[] = [];
    const flexQty = f?.quantity ?? 0;
    const codexQty = c?.quantity ?? 0;
    const consistent = Math.abs(flexQty - codexQty - net) <= QUANTITY_TOLERANCE;
    if (!consistent || Math.abs(flexQty - codexQty) > QUANTITY_TOLERANCE)
      out.push({
        ...base,
        field: 'quantity',
        flex: f?.quantity ?? null,
        codex: c?.quantity ?? null,
        explained: consistent,
      });
    if (f && c && !avgCostsAgree(f.avgCostNative, c.avgCostNative))
      out.push({
        ...base,
        field: 'avgCost',
        flex: f.avgCostNative,
        codex: c.avgCostNative,
        explained: true,
      });
    return out;
  });
  // Trades in a stock that neither read holds must cancel out. Otherwise a read left out a
  // holding, or a trade's ticker matches no holding.
  const orphans = [...trades.net]
    .filter(([key, group]) => !used.has(key) && Math.abs(group.net) > QUANTITY_TOLERANCE)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([, group]): HoldingDifference => ({
        instrumentId: null,
        symbol: group.symbol,
        currency: group.currency,
        field: 'trades',
        flex: null,
        codex: null,
        tradesBetween: group.net,
        explained: false,
      })
    );
  return [...rows, ...orphans];
}

/** Whether two average costs agree within the rounding tolerance. */
export function avgCostsAgree(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * AVG_COST_TOLERANCE;
}

function cashDifferences(
  flex: BrokerSnapshot,
  codex: BrokerSnapshot,
  trades: Trades
): { differences: CashDifference[]; compared: number } {
  const balance = (s: BrokerSnapshot) =>
    new Map(s.cash.balances.map((b) => [b.currency, b.cashBalance]));
  const flexCash = balance(flex);
  const codexCash = balance(codex);
  const currencies = [...new Set([...flexCash.keys(), ...codexCash.keys()])].sort();
  const traded = new Set([...trades.net.values()].map((group) => group.currency));
  const differences = currencies.flatMap((currency) => {
    const f = flexCash.get(currency) ?? null;
    const c = codexCash.get(currency) ?? null;
    // One API can leave out a zero balance that the other lists.
    const allowed = Math.max(
      CASH_ABSOLUTE_TOLERANCE,
      Math.max(Math.abs(f ?? 0), Math.abs(c ?? 0)) * CASH_RELATIVE_TOLERANCE
    );
    if (Math.abs((f ?? 0) - (c ?? 0)) <= allowed) return [];
    // Trades in this currency move its cash, by amounts the snapshots do not carry.
    return [{ currency, flex: f, codex: c, explained: traded.has(currency) }];
  });
  return { differences, compared: currencies.length };
}

/** Compares a Flex snapshot with a Codex snapshot of the same account. Pure. */
export function compareFlexWithCodex(
  flex: BrokerSnapshot,
  codex: BrokerSnapshot
): SnapshotComparison {
  const trades = unpairedTrades(flex, codex);
  const holdings = holdingDifferences(flex, codex, trades);
  const cash = cashDifferences(flex, codex, trades);
  const executions = trades.missing;
  const unexplained =
    [...holdings, ...cash.differences].filter((d) => !d.explained).length + executions.length;
  const differences = holdings.length + cash.differences.length + executions.length;
  const result: ComparisonResult =
    differences === 0 ? 'match' : unexplained === 0 ? 'explained' : 'differs';
  const ids = new Set([...flex.holdings, ...codex.holdings].map((h) => h.instrumentId));
  return {
    version: 1,
    result,
    flexAsOf: flex.asOf,
    codexAsOf: codex.asOf,
    tradesBetween: trades.between,
    compared: { holdings: ids.size, currencies: cash.compared, executions: trades.paired },
    counts: {
      holdings: holdings.length,
      cash: cash.differences.length,
      executions: executions.length,
      unexplained,
    },
    holdings: holdings.slice(0, MAX_LISTED_DIFFERENCES),
    cash: cash.differences.slice(0, MAX_LISTED_DIFFERENCES),
    executions: executions.slice(0, MAX_LISTED_DIFFERENCES),
  };
}
