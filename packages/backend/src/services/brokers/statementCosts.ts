import { prisma } from '../../lib/prisma.js';
import { IBKR_FLEX, whileIbkrFlexConnected, type Transaction } from './credentialStore.js';
import type { BrokerHolding, BrokerSnapshot } from './snapshot.js';
import {
  avgCostsAgree,
  CODEX_DEFAULT_COVERAGE_MS,
  EXECUTION_TIME_TOLERANCE_MS,
  FLEX_NEXT_DAY_MARGIN_MS,
  QUANTITY_TOLERANCE,
  VENUE_SUFFIX,
} from './snapshotComparison.js';

/**
 * IBKR's statement cost is a holding's cost in FolioBuddy. The statement deducts capital
 * that a company paid back to its shareholders. IBKR's live average price never does.
 *
 * The statement closes once a day. So the IBKR sync uses it only while the holding has not
 * traded since that close. After a trade, the sync keeps IBKR's live average until the next
 * statement covers the trade.
 *
 * A sync's preview and its apply must compute the same costs. So the preview records which
 * report it read (the report's close), and the apply reads exactly that report. The newest
 * few reports stay saved, so a report saved during a sync changes nothing for that sync.
 */

/** Reports kept per user. A sync's own report survives two newer saves during the sync. */
const KEPT_REPORTS = 3;

export interface StatementCost {
  instrumentId: number;
  currency: string;
  quantity: number;
  avgCostNative: number;
  /** The statement's close. */
  asOf: Date;
}

/**
 * `kept`: a report for the same or a later close is already saved.
 * `disconnected`: the connection ended.
 */
export type StatementCostsOutcome = 'saved' | 'kept' | 'disconnected';

async function addStatementCosts(
  tx: Transaction,
  userId: string,
  holdings: BrokerHolding[],
  asOf: Date
): Promise<'saved' | 'kept'> {
  const mine = { userId, connector: IBKR_FLEX };
  const sameOrNewer = await tx.brokerStatementCost.findFirst({
    where: { ...mine, asOf: { gte: asOf } },
    select: { asOf: true },
  });
  if (sameOrNewer) return 'kept';
  // A report without holdings means no statement cost can apply.
  if (!holdings.length) {
    await tx.brokerStatementCost.deleteMany({ where: mine });
    return 'saved';
  }
  await tx.brokerStatementCost.createMany({
    data: holdings.map((h) => ({
      ...mine,
      instrumentId: h.instrumentId,
      currency: h.currency,
      quantity: h.quantity,
      avgCostNative: h.avgCostNative,
      asOf,
    })),
  });
  const kept = await tx.brokerStatementCost.findMany({
    where: mine,
    distinct: ['asOf'],
    orderBy: { asOf: 'desc' },
    take: KEPT_REPORTS,
    select: { asOf: true },
  });
  await tx.brokerStatementCost.deleteMany({
    where: { ...mine, asOf: { lt: kept[kept.length - 1].asOf } },
  });
  return 'saved';
}

/**
 * Saves this Flex report's statement costs. A report not newer than the saved one changes
 * nothing. Saves nothing when the connection the report came from ended.
 */
export async function saveStatementCosts(
  userId: string,
  flex: BrokerSnapshot,
  connectedAt: Date
): Promise<StatementCostsOutcome> {
  const result: { outcome: StatementCostsOutcome } = { outcome: 'disconnected' };
  await whileIbkrFlexConnected(userId, connectedAt, async (tx) => {
    result.outcome = await addStatementCosts(tx, userId, flex.holdings, new Date(flex.asOf));
  });
  return result.outcome;
}

/** Deletes the user's statement costs, so the IBKR sync goes back to the live average. */
export async function deleteStatementCosts(userId: string): Promise<void> {
  await prisma.brokerStatementCost.deleteMany({ where: { userId, connector: IBKR_FLEX } });
}

type StatementCostReader = {
  brokerStatementCost: Pick<typeof prisma.brokerStatementCost, 'findFirst' | 'findMany'>;
};

/** A report's statement costs by IBKR conid, and the report's close (null: no report). */
export interface StatementReport {
  report: Date | null;
  costs: Map<number, StatementCost>;
}

/**
 * The statement costs of one saved report. `report` undefined reads the newest report, as a
 * preview does. A Date reads the report with that close, as an apply does. null reads none.
 */
export async function statementCostsFor(
  tx: StatementCostReader,
  userId: string,
  report?: Date | null
): Promise<StatementReport> {
  const mine = { userId, connector: IBKR_FLEX };
  const asOf =
    report === undefined
      ? (
          await tx.brokerStatementCost.findFirst({
            where: mine,
            orderBy: { asOf: 'desc' },
            select: { asOf: true },
          })
        )?.asOf
      : report;
  if (!asOf) return { report: null, costs: new Map() };
  const rows = await tx.brokerStatementCost.findMany({
    where: { ...mine, asOf },
    select: { instrumentId: true, currency: true, quantity: true, avgCostNative: true, asOf: true },
  });
  return { report: asOf, costs: new Map(rows.map((row) => [row.instrumentId, row])) };
}

/**
 * The statement cost to use for a holding in a live IBKR snapshot, or null to keep the
 * live average. The statement applies only while the holding has not traded since it closed:
 * - same currency and quantity, and the statement closed before the snapshot was read
 * - the snapshot's trade list reaches back to the close
 * - that list has no trade in this stock since the close
 * - the statement cost differs from the live average by more than the 0.1% tolerance, so
 *   rounding alone never switches the cost back and forth
 *
 * IBKR dates a late Tokyo or Seoul fill on the next trade date. So a trade in the last
 * 5 hours before the close counts as after it. The Mac check mirrors this rule
 * (scripts/ibkr-sync-helper/audit.mjs), and statement-rule-cases.json tests both.
 */
export function applicableStatementCost(
  statement: StatementCost | undefined,
  holding: BrokerHolding,
  snapshot: BrokerSnapshot
): StatementCost | null {
  if (!statement || statement.currency !== holding.currency) return null;
  if (Math.abs(statement.quantity - holding.quantity) > QUANTITY_TOLERANCE) return null;
  const close = statement.asOf.getTime();
  if (close > Date.parse(snapshot.asOf)) return null;
  const since = close - FLEX_NEXT_DAY_MARGIN_MS - EXECUTION_TIME_TOLERANCE_MS;
  const coveredFrom = snapshot.executionsFrom
    ? Date.parse(snapshot.executionsFrom)
    : Date.parse(snapshot.readStartedAt) - CODEX_DEFAULT_COVERAGE_MS;
  if (coveredFrom > close) return null;
  if (avgCostsAgree(statement.avgCostNative, holding.avgCostNative)) return null;
  const code = holding.yahooSymbol.replace(VENUE_SUFFIX, '');
  const traded = snapshot.executions.some(
    (e) => e.symbol === code && e.currency === holding.currency && Date.parse(e.date) >= since
  );
  return traded ? null : statement;
}
