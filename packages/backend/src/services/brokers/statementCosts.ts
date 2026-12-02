import { prisma } from '../../lib/prisma.js';
import { IBKR_FLEX, whileIbkrFlexConnected, type Transaction } from './credentialStore.js';
import type { BrokerHolding, BrokerSnapshot } from './snapshot.js';
import {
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
 * A sync's preview and its apply must compute the same costs. So a sync uses only the newest
 * report saved before its capture started, and the newest few reports stay saved. A report
 * saved during a sync then changes nothing for that sync.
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
  const savedAt = new Date();
  await tx.brokerStatementCost.createMany({
    data: holdings.map((h) => ({
      ...mine,
      instrumentId: h.instrumentId,
      currency: h.currency,
      quantity: h.quantity,
      avgCostNative: h.avgCostNative,
      asOf,
      savedAt,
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

/**
 * The statement costs, by IBKR conid, of the newest report saved at or before `capturedFrom`
 * (the start of a sync's capture). Empty when no report was saved by then.
 */
export async function statementCostsFor(
  tx: StatementCostReader,
  userId: string,
  capturedFrom: Date
): Promise<Map<number, StatementCost>> {
  const saved = { userId, connector: IBKR_FLEX, savedAt: { lte: capturedFrom } };
  const newest = await tx.brokerStatementCost.findFirst({
    where: saved,
    orderBy: { asOf: 'desc' },
    select: { asOf: true },
  });
  if (!newest) return new Map();
  const rows = await tx.brokerStatementCost.findMany({
    where: { ...saved, asOf: newest.asOf },
    select: { instrumentId: true, currency: true, quantity: true, avgCostNative: true, asOf: true },
  });
  return new Map(rows.map((row) => [row.instrumentId, row]));
}

/**
 * The statement cost to use for a holding in a live IBKR snapshot, or null to keep the
 * live average. The statement applies only while the holding has not traded since it closed:
 * - same currency and quantity, and the statement closed before the snapshot was read
 * - the snapshot's trade list covers the time since the close
 * - that list has no trade in this stock since the close
 *
 * IBKR dates a late Tokyo or Seoul fill on the next trade date. So a trade in the last
 * 5 hours before the close counts as after it.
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
  if (coveredFrom > since) return null;
  const code = holding.yahooSymbol.replace(VENUE_SUFFIX, '');
  const traded = snapshot.executions.some(
    (e) => e.symbol === code && e.currency === holding.currency && Date.parse(e.date) >= since
  );
  return traded ? null : statement;
}
