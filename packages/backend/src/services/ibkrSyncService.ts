import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { calculatePositionValue } from '../lib/domain.js';
import { navTransaction } from './unitTrustNavService.js';
import { projectNativeCosts } from './nativeCostService.js';
import {
  isBrokerCash,
  requireIbkr,
  validateIbkrCapture,
  type IbkrCashSnapshot,
} from './ibkrCapture.js';
import { ibkrCaptureSnapshot } from './brokers/ibkrCodex.js';
import {
  BROKER_STORAGE_LOCATIONS,
  parseBrokerSnapshot,
  type BrokerSnapshot,
} from './brokers/snapshot.js';
import {
  applicableStatementCost,
  statementCostsFor,
  type StatementCost,
} from './brokers/statementCosts.js';
import {
  EXECUTION_TIME_TOLERANCE_MS,
  FLEX_NEXT_DAY_MARGIN_MS,
} from './brokers/snapshotComparison.js';
import { AppError } from '../middleware/errorHandler.js';

/**
 * The read is older than what is saved: a newer sync or cash edit, or the same read was
 * saved and then undone. A caller reads the broker again. The automatic sync records this
 * as "nothing new", not as a failure.
 */
export class StaleBrokerReadError extends AppError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'StaleBrokerReadError';
  }
}
function requireFresh(value: unknown, message: string): asserts value {
  if (!value) throw new StaleBrokerReadError(message);
}

/**
 * How far before a Flex report's close a saved write makes the report stale. IBKR dates a
 * late Tokyo or Seoul fill on the next trade date, so a report can miss a trade that a Mac
 * (Codex) sync in the hours before the close already saved. A Flex report never overwrites
 * such a write. Other sources start their window at the read itself.
 */
export function staleMarginMs(snapshot: BrokerSnapshot): number {
  return snapshot.source === 'ibkr-flex'
    ? FLEX_NEXT_DAY_MARGIN_MS + EXECUTION_TIME_TOLERANCE_MS
    : 0;
}

/** A Flex report's cost is IBKR's statement cost (costBasisPrice) at the report's close. */
function flexStatement(snapshot: BrokerSnapshot, holding: BrokerSnapshot['holdings'][number]) {
  if (snapshot.source !== 'ibkr-flex') return null;
  return {
    instrumentId: holding.instrumentId,
    currency: holding.currency,
    quantity: holding.quantity,
    avgCostNative: holding.avgCostNative,
    asOf: new Date(snapshot.asOf),
  } satisfies StatementCost;
}

export type IbkrTransaction = Omit<
  typeof prisma,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;
type Tx = IbkrTransaction;
/**
 * The broker account a run reconciles. A run reads and writes only the owner's rows stored
 * at this location. The pipeline, the `ibkr…` columns and `IbkrSyncRun` predate Tiger and
 * keep their names.
 */
export type SyncLocation = (typeof BROKER_STORAGE_LOCATIONS)[number];
const IBKR: SyncLocation = 'IBKR';
function syncLocation(value: unknown): SyncLocation {
  requireIbkr(
    BROKER_STORAGE_LOCATIONS.includes(value as SyncLocation),
    'This checkpoint names an unknown broker account'
  );
  return value as SyncLocation;
}
type Row = Awaited<
  ReturnType<
    typeof prisma.position.findMany<{
      include: { asset: true; history: true };
    }>
  >
>[number];
type Checkpoint = ReturnType<typeof checkpoint>;
type Patch = {
  id: string;
  quantity: number;
  avgCostNative: number | null;
  costCurrency: string | null;
  ibkrContractId: number | null;
  ibkrSyncedAt: string | null;
  ibkrCash: IbkrCashSnapshot | null;
  avgCostUsd: number;
};

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)])
    );
  return value;
}
function hash(value: unknown) {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}
function checkpoint(row: Row) {
  requireIbkr(row.history.length <= 500, 'Position history requires a larger reviewed checkpoint');
  return {
    id: row.id,
    assetId: row.assetId,
    userId: row.userId,
    quantity: row.quantity,
    avgCostUsd: row.avgCostUsd,
    avgCostNative: row.avgCostNative,
    costCurrency: row.costCurrency,
    ibkrContractId: row.ibkrContractId,
    ibkrSyncedAt: row.ibkrSyncedAt?.toISOString() ?? null,
    ibkrCash: row.ibkrCash,
    storageType: row.storageType,
    storageLocation: row.storageLocation,
    custodyOf: row.custodyOf,
    notes: row.notes,
    asset: {
      id: row.assetId,
      symbol: row.asset.symbol,
      category: row.asset.category,
      nativeCurrency: row.asset.nativeCurrency,
      priceProvider: row.asset.priceProvider,
      providerAssetId: row.asset.providerAssetId,
    },
    historyHash: hash([...row.history].sort((a, b) => a.id.localeCompare(b.id))),
  };
}
async function rowsFor(tx: Tx, userId: string, location: SyncLocation) {
  return tx.position.findMany({
    where: { userId, storageType: 'BROKERAGE', storageLocation: location, custodyOf: null },
    include: { asset: true, history: { take: 501 } },
    orderBy: { id: 'asc' },
  });
}
function cashRow(rows: Row[], id: string, location: SyncLocation) {
  const isCash = (p: Row) => isBrokerCash(p, location);
  const row = rows.find((p) => p.id === id);
  requireIbkr(row && isCash(row), `Select an owned ${location} fiat cash position`);
  requireIbkr(
    row.asset.symbol === 'USD' &&
      row.asset.nativeCurrency === 'USD' &&
      row.asset.priceProvider === 'manual' &&
      row.asset.currentPriceUsd === 1,
    `${location} cash needs its existing USD cash record with a unit price of 1`
  );
  requireIbkr(
    rows.filter(isCash).length === 1,
    `Multiple ${location} cash records need review before consolidation`
  );
  return row;
}
function cashPatch(row: Row, cash: IbkrCashSnapshot): Patch {
  return {
    id: row.id,
    quantity: cash.netCashUsd,
    avgCostUsd: 1,
    avgCostNative: null,
    costCurrency: null,
    ibkrContractId: null,
    ibkrSyncedAt: new Date(cash.capturedAt).toISOString(),
    ibkrCash: cash,
  };
}
function afterCheckpoint(before: Checkpoint, patch?: Patch): Checkpoint {
  return patch
    ? { ...before, ...patch, ibkrCash: json(patch.ibkrCash) as Prisma.JsonValue }
    : before;
}

// Permit machine-level transport rounding only in fields this sync writes.
// Before-state guards and stored audit checkpoints still compare exactly.
function sameWrittenState(actual: Checkpoint[], expected: Checkpoint[], patches: Patch[]) {
  const numeric = (a: unknown, b: unknown): boolean =>
    typeof a === 'number' &&
    typeof b === 'number' &&
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.abs(a - b) <= 2 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE);
  const normalize = (a: unknown, b: unknown): unknown => {
    if (numeric(a, b)) return b;
    if (Array.isArray(a) && Array.isArray(b)) return a.map((v, i) => normalize(v, b[i]));
    if (a && b && typeof a === 'object' && typeof b === 'object')
      return Object.fromEntries(
        Object.entries(a).map(([key, value]) => [
          key,
          normalize(value, (b as Record<string, unknown>)[key]),
        ])
      );
    return a;
  };
  return (
    hash(
      actual.map((row) => {
        if (!patches.some((p) => p.id === row.id)) return row;
        const target = expected.find((p) => p.id === row.id);
        if (!target) return row;
        return {
          ...row,
          quantity: numeric(row.quantity, target.quantity) ? target.quantity : row.quantity,
          avgCostNative: numeric(row.avgCostNative, target.avgCostNative)
            ? target.avgCostNative
            : row.avgCostNative,
          ibkrCash: normalize(row.ibkrCash, target.ibkrCash),
        };
      })
    ) === hash(expected)
  );
}

/** The cash anchor's stored snapshot, built from the broker's cash at the data's as-of time. */
function brokerCashSnapshot(snapshot: BrokerSnapshot): IbkrCashSnapshot {
  return {
    capturedAt: snapshot.asOf,
    source: snapshot.storageLocation === 'Tiger' ? 'tiger' : 'ibkr',
    ...snapshot.cash,
  };
}

/**
 * Patches for a live broker snapshot. An IBKR holding takes its cost from the saved IBKR
 * statement while it has not traded since the statement (statementCosts.ts), else from the
 * live average. `fromStatement` maps each position that took a statement cost to that
 * statement. `location` is the snapshot's own storage location: the caller checked it.
 */
function syncPatches(
  rows: Row[],
  cashId: string,
  snapshot: BrokerSnapshot,
  cash: IbkrCashSnapshot,
  statements: Map<number, StatementCost>
) {
  const location = snapshot.storageLocation;
  const anchor = cashRow(rows, cashId, location);
  const fromStatement = new Map<string, StatementCost>();
  const securities = rows.filter((p) => ['EQUITY', 'ETF'].includes(p.asset.category));
  requireIbkr(
    rows.every((p) => p.id === anchor.id || securities.includes(p)),
    `An unsupported ${location} holding needs review`
  );
  const syncedAt = new Date(snapshot.asOf).toISOString();
  const matched = new Set<string>();
  const patches: Patch[] = [];
  // Snapshots leave out closed (zero) contracts. Those go through the same
  // closing-sale checks as absent holdings and keep the saved cost basis.
  for (const holding of snapshot.holdings) {
    const symbol = holding.yahooSymbol;
    const matches = securities.filter((p) =>
      p.ibkrContractId != null
        ? p.ibkrContractId === holding.instrumentId
        : p.asset.symbol.toUpperCase() === symbol &&
          p.asset.providerAssetId?.toUpperCase() === symbol
    );
    requireIbkr(
      matches.length === 1,
      `${symbol}: add or resolve exactly one ${location} holding before syncing`
    );
    const row = matches[0];
    requireIbkr(
      Number.isFinite(holding.quantity * row.avgCostUsd) &&
        Number.isFinite(holding.quantity * (row.asset.currentPriceUsd ?? 0)),
      `${symbol}: position value exceeds the supported numeric range`
    );
    requireIbkr(
      !matched.has(row.id) &&
        row.asset.nativeCurrency === holding.currency &&
        row.asset.priceProvider === 'yahoo' &&
        row.asset.symbol.toUpperCase() === symbol &&
        row.asset.providerAssetId?.toUpperCase() === symbol,
      `${symbol}: contract, ticker or native currency differs`
    );
    requireIbkr(
      ['USD', 'SGD', 'JPY', 'TWD', 'KRW', 'NOK', 'GBP'].includes(holding.currency),
      `${symbol}: native cost currency is not supported`
    );
    matched.add(row.id);
    const statement =
      flexStatement(snapshot, holding) ??
      applicableStatementCost(statements.get(holding.instrumentId), holding, snapshot);
    if (statement) fromStatement.set(row.id, statement);
    patches.push({
      id: row.id,
      quantity: holding.quantity,
      avgCostUsd: row.avgCostUsd,
      avgCostNative: statement?.avgCostNative ?? holding.avgCostNative,
      costCurrency: holding.currency,
      ibkrContractId: holding.instrumentId,
      ibkrSyncedAt: syncedAt,
      ibkrCash: null,
    });
  }
  for (const row of securities.filter((p) => !matched.has(p.id))) {
    requireIbkr(
      row.ibkrContractId && row.ibkrSyncedAt,
      `${row.asset.symbol}: an unlinked holding is absent from ${location}; review required`
    );
    if (row.quantity === 0) continue;
    requireIbkr(
      !snapshot.executionsFrom ||
        row.ibkrSyncedAt!.getTime() >= Date.parse(snapshot.executionsFrom),
      `${row.asset.symbol}: available trade history does not cover the prior sync; review required`
    );
    // A missing contract can be closed only with identified executions after the last sync.
    const code = row.asset.symbol.replace(/\.(KS|KQ|T|OL|SI|TW)$/, '');
    const sold = snapshot.executions
      .filter(
        (e) =>
          e.symbol === code &&
          e.currency === row.asset.nativeCurrency &&
          Date.parse(e.date) > row.ibkrSyncedAt!.getTime() &&
          Date.parse(e.date) <= Date.parse(snapshot.asOf)
      )
      .reduce((net, e) => net + (e.side === 'SELL' ? e.quantity : -e.quantity), 0);
    requireIbkr(
      Math.abs(sold - row.quantity) < 0.000001,
      `${row.asset.symbol}: missing holding needs complete closing-sale evidence`
    );
    patches.push({
      id: row.id,
      quantity: 0,
      avgCostUsd: row.avgCostUsd,
      avgCostNative: row.avgCostNative,
      costCurrency: row.costCurrency,
      ibkrContractId: row.ibkrContractId,
      ibkrSyncedAt: syncedAt,
      ibkrCash: null,
    });
  }
  return { patches: [...patches, cashPatch(anchor, cash)], fromStatement };
}

type CostSource = 'statement' | 'live' | 'restore';
const sameCost = (a: number | null, b: number | null) => a?.toPrecision(15) === b?.toPrecision(15);

/** Saves one note for each holding whose native average cost a run changed or undid. */
async function noteCostChanges(
  tx: Tx,
  userId: string,
  syncRunId: string,
  changes: Array<{
    positionId: string;
    currency: string;
    previous: number | null;
    next: number | null;
    source: CostSource;
    statementAsOf?: Date;
  }>
) {
  const data = changes
    .filter((change) => !sameCost(change.previous, change.next))
    .map((change) => ({
      userId,
      positionId: change.positionId,
      currency: change.currency,
      previousAvgCostNative: change.previous,
      avgCostNative: change.next,
      source: change.source,
      statementAsOf: change.statementAsOf ?? null,
      syncRunId,
    }));
  if (data.length) await tx.positionCostChange.createMany({ data });
}

export const manualIbkrCashSchema = z.object({
  capturedAt: z.string().datetime(),
  balances: z
    .array(
      z.object({
        currency: z.enum(['USD', 'SGD', 'JPY', 'TWD', 'KRW', 'NOK', 'GBP']),
        cashBalance: z.number().finite(),
      })
    )
    .min(1)
    .max(20),
});
async function manualCash(tx: Tx, raw: unknown): Promise<IbkrCashSnapshot> {
  const input = manualIbkrCashSchema.parse(raw);
  requireIbkr(
    Date.now() - Date.parse(input.capturedAt) < 900000 &&
      Date.parse(input.capturedAt) <= Date.now() + 30000,
    'Cash edit preview expired'
  );
  requireIbkr(
    new Set(input.balances.map((b) => b.currency)).size === input.balances.length,
    'Use one balance per currency'
  );
  const rates = await tx.fxRate.findMany({
    where: {
      fromCcy: 'USD',
      toCcy: { in: input.balances.filter((b) => b.currency !== 'USD').map((b) => b.currency) },
    },
  });
  const balances = input.balances.map((b) => {
    const fx = rates.find((r) => r.toCcy === b.currency);
    requireIbkr(
      b.currency === 'USD' ||
        (fx &&
          Number.isFinite(fx.rate) &&
          fx.rate > 0 &&
          Date.now() - fx.timestamp.getTime() < 48 * 3600000 &&
          fx.timestamp.getTime() <= Date.now() + 300000),
      `A recent USD/${b.currency} rate is required for this cash edit`
    );
    return { ...b, fxRateToUsd: b.currency === 'USD' ? 1 : 1 / fx!.rate };
  });
  const netCashUsd = balances.reduce((sum, b) => sum + b.cashBalance * b.fxRateToUsd, 0);
  requireIbkr(Number.isFinite(netCashUsd), 'Cash conversion exceeds the supported numeric range');
  return {
    capturedAt: input.capturedAt,
    source: 'manual',
    balances,
    baseCurrency: 'USD',
    baseCash: netCashUsd,
    baseToUsd: 1,
    netCashUsd,
  };
}

export type IbkrReconcileOptions = {
  kind: 'sync' | 'cash';
  cashPositionId: string;
  /** A Codex capture (`sync`) or a manual cash edit (`cash`). Not read with `snapshot`. */
  input?: unknown;
  /**
   * A snapshot a server-side connector fetched, for a `sync`. It is validated again here
   * and takes the place of `input`, so no Codex capture check runs.
   */
  snapshot?: BrokerSnapshot;
  /** The broker account to reconcile. Default: IBKR. The snapshot must name the same one. */
  storageLocation?: SyncLocation;
  expectedState?: string;
  /**
   * The caller's Mac check accepts saved IBKR statement costs. Older Mac workers and helpers
   * require IBKR's live average, so the sync uses statements only when this is set.
   */
  statementCosts?: boolean;
  /**
   * The close of the statement report the preview read (its `backup.statementReport`), or
   * null when it read none. An apply with statement costs reads exactly this report.
   */
  statementReport?: string | null;
};

/** The report a statement-cost sync reads: the newest on preview, the previewed one on apply. */
function pinnedReport(options: IbkrReconcileOptions): Date | null | undefined {
  if (!options.expectedState) return undefined;
  const pin = options.statementReport;
  requireIbkr(pin !== undefined, 'The IBKR preview lacks its statement report; preview again');
  if (pin === null) return null;
  const report = new Date(pin);
  requireIbkr(Number.isFinite(report.getTime()), 'The IBKR statement report is invalid');
  return report;
}

/** The statements a sync used, so the Mac check can verify each statement cost. */
function statementEvidence(used: Iterable<StatementCost>) {
  return [...used]
    .map((s) => ({
      instrumentId: s.instrumentId,
      currency: s.currency,
      quantity: s.quantity,
      avgCostNative: s.avgCostNative,
      asOf: s.asOf.toISOString(),
    }))
    .sort((a, b) => a.instrumentId - b.instrumentId);
}

export async function reconcileIbkr(userId: string, options: IbkrReconcileOptions) {
  return navTransaction((tx) => reconcileIbkrInTransaction(tx, userId, options));
}

/** Device authorization and replay consumption share this transaction with the writes. */
export async function reconcileIbkrInTransaction(
  tx: Tx,
  userId: string,
  options: IbkrReconcileOptions
) {
  const location = options.storageLocation ?? IBKR;
  // A fetched snapshot is its own source. Only the Codex path sends a capture.
  const fetched = options.snapshot === undefined ? null : parseBrokerSnapshot(options.snapshot);
  requireIbkr(!fetched || options.kind === 'sync', 'A broker snapshot can only be used for a sync');
  requireIbkr(!fetched || !options.statementCosts, 'Statement costs apply to IBKR captures only');
  // A Codex capture always reads IBKR, and a manual cash edit is an IBKR feature.
  requireIbkr(fetched || location === IBKR, `${location} needs a broker snapshot to sync`);
  const source =
    fetched ??
    (options.kind === 'sync'
      ? validateIbkrCapture(options.input).capture
      : manualIbkrCashSchema.parse(options.input));
  const captureHash = hash({ kind: options.kind, cashPositionId: options.cashPositionId, source });
  // A fetched snapshot is saved without its trade list. The run keeps the holdings and cash
  // the review showed, and no more of the broker's reply. The hash covers the whole read.
  const savedSource = fetched ? { ...fetched, executions: [] } : source;
  const prior = await tx.ibkrSyncRun.findUnique({
    where: { userId_captureHash: { userId, captureHash } },
  });
  const rows = await rowsFor(tx, userId, location);
  const before = rows.map(checkpoint);
  if (prior) {
    requireFresh(
      !prior.restoredAt &&
        (prior.storageLocation ?? IBKR) === location &&
        hash(before) === hash(prior.after),
      `This capture was restored or superseded; read ${location} again`
    );
    return {
      applied: true,
      unchanged: true,
      runId: prior.id,
      review: [],
      cash: rows.find((p) => p.id === options.cashPositionId)?.ibkrCash,
      backup: { version: 1, runId: prior.id, before: prior.before, after: prior.after },
    };
  }
  const snapshot = fetched ?? (options.kind === 'sync' ? ibkrCaptureSnapshot(source) : null);
  if (snapshot) {
    requireIbkr(
      snapshot.storageLocation === location,
      `This snapshot is not from the ${location} account`
    );
    const startedAt = Date.parse(snapshot.readStartedAt) - staleMarginMs(snapshot);
    const newer = `A newer ${location} sync or cash edit was saved after this capture started; read ${location} again`;
    for (const row of before) {
      const cashTime = (row.ibkrCash as unknown as IbkrCashSnapshot | null)?.capturedAt;
      for (const timestamp of [row.ibkrSyncedAt, cashTime]) {
        requireIbkr(timestamp == null || Number.isFinite(Date.parse(timestamp)), newer);
        requireFresh(timestamp == null || Date.parse(timestamp) <= startedAt, newer);
      }
    }
  }
  const cash = snapshot ? brokerCashSnapshot(snapshot) : await manualCash(tx, source);
  // The apply reads the report its preview read, so a newer report changes nothing.
  const statements =
    snapshot && options.statementCosts
      ? await statementCostsFor(tx, userId, pinnedReport(options))
      : null;
  const { patches, fromStatement } = snapshot
    ? syncPatches(rows, options.cashPositionId, snapshot, cash, statements?.costs ?? new Map())
    : {
        patches: [cashPatch(cashRow(rows, options.cashPositionId, location), cash)],
        fromStatement: new Map<string, StatementCost>(),
      };
  const after = before.map((p) =>
    afterCheckpoint(
      p,
      patches.find((patch) => patch.id === p.id)
    )
  );
  const state = hash({ before, after });
  const projected = await projectNativeCosts(
    rows.map((p) => ({ ...p, ...patches.find((patch) => patch.id === p.id), asset: p.asset })),
    tx
  );
  const review = patches.map((patch) => {
    const old = rows.find((p) => p.id === patch.id)!;
    const next = projected.find((p) => p.id === patch.id)!;
    return {
      id: patch.id,
      symbol: old.asset.symbol,
      cash: isBrokerCash(old, location),
      previousQuantity: old.quantity,
      quantity: patch.quantity,
      previousAvgCostNative: old.avgCostNative,
      avgCostNative: patch.avgCostNative,
      costCurrency: patch.costCurrency,
      avgCostUsd: next.avgCostUsd,
      recordedAvgCostUsd: old.avgCostUsd,
    };
  });
  const backup = {
    version: 1,
    captureHash,
    before,
    after,
    source: savedSource,
    ...(statements && {
      statementReport: statements.report?.toISOString() ?? null,
      statements: statementEvidence(fromStatement.values()),
    }),
  };
  const financial = (list: Checkpoint[]) =>
    list.map(({ ibkrSyncedAt: _time, ibkrCash, quantity, avgCostNative, ...p }) => ({
      ...p,
      quantity: ibkrCash ? null : quantity,
      avgCostNative: avgCostNative == null ? null : Number(avgCostNative.toPrecision(15)),
      ibkrCash: ibkrCash
        ? (ibkrCash as unknown as IbkrCashSnapshot).balances
            .map(({ currency, cashBalance }) => ({ currency, cashBalance }))
            .sort((a, b) => a.currency.localeCompare(b.currency))
        : null,
    }));
  const unchanged = hash(financial(before)) === hash(financial(after));
  if (!options.expectedState) return { applied: false, unchanged, state, backup, review, cash };
  requireIbkr(
    options.expectedState === state,
    `${location} records or FX changed after preview; preview again`
  );
  for (const patch of patches) {
    const row = rows.find((p) => p.id === patch.id)!;
    const { id, ibkrCash, ibkrSyncedAt, ...data } = patch;
    await tx.position.update({
      where: { id, userId },
      data: {
        ...data,
        ibkrSyncedAt: ibkrSyncedAt ? new Date(ibkrSyncedAt) : null,
        ibkrCash: ibkrCash ? json(ibkrCash) : Prisma.DbNull,
        ...calculatePositionValue({
          quantity: data.quantity,
          avgCostUsd: data.avgCostUsd,
          currentPriceUsd: row.asset.currentPriceUsd,
        }),
      },
    });
  }
  const readback = (await rowsFor(tx, userId, location)).map(checkpoint);
  requireIbkr(
    sameWrittenState(readback, after, patches),
    `${location} reconciliation readback differs`
  );
  const run = await tx.ibkrSyncRun.create({
    data: {
      userId,
      captureHash,
      kind: options.kind,
      // An IBKR run leaves the column to its database default ('IBKR'), so the saved IBKR
      // data stays exactly what it was before runs had a location.
      ...(location !== IBKR && { storageLocation: location }),
      source: json(savedSource),
      before: json(before),
      after: json(readback),
    },
  });
  await noteCostChanges(
    tx,
    userId,
    run.id,
    patches.flatMap((patch) => {
      const old = rows.find((p) => p.id === patch.id)!;
      if (isBrokerCash(old, location)) return [];
      return [
        {
          positionId: patch.id,
          currency: patch.costCurrency ?? old.asset.nativeCurrency,
          previous: old.avgCostNative,
          next: patch.avgCostNative,
          source: fromStatement.has(patch.id) ? ('statement' as const) : ('live' as const),
          statementAsOf: fromStatement.get(patch.id)?.asOf,
        },
      ];
    })
  );
  return {
    applied: true,
    unchanged,
    state,
    runId: run.id,
    backup: { ...backup, runId: run.id },
    review,
    cash,
  };
}

/** Restore server-held checkpoints; a downloaded backup never grants mutation authority. */
export async function restoreIbkr(
  userId: string,
  runId: string,
  apply: boolean,
  location: SyncLocation = IBKR
) {
  return navTransaction((tx) => restoreIbkrInTransaction(tx, userId, runId, apply, location));
}

/**
 * `location` is the broker account the caller may restore. The run must be one of its
 * runs, so an IBKR route never restores a Tiger checkpoint and the reverse.
 */
export async function restoreIbkrInTransaction(
  tx: Tx,
  userId: string,
  runId: string,
  apply: boolean,
  location: SyncLocation = IBKR
) {
  const run = await tx.ibkrSyncRun.findFirst({ where: { id: runId, userId } });
  requireIbkr(
    run && !run.restoredAt && syncLocation(run.storageLocation ?? IBKR) === location,
    `${location} checkpoint is unavailable or already restored`
  );
  const rows = await rowsFor(tx, userId, location);
  requireIbkr(
    hash(rows.map(checkpoint)) === hash(run.after),
    `${location} records changed after this checkpoint; restoration needs review`
  );
  const before = run.before as unknown as Checkpoint[];
  if (apply) {
    for (const saved of before) {
      const row = rows.find((p) => p.id === saved.id)!;
      await tx.position.update({
        where: { id: saved.id, userId },
        data: {
          quantity: saved.quantity,
          avgCostUsd: saved.avgCostUsd,
          avgCostNative: saved.avgCostNative,
          costCurrency: saved.costCurrency,
          ibkrContractId: saved.ibkrContractId,
          ibkrSyncedAt: saved.ibkrSyncedAt ? new Date(saved.ibkrSyncedAt) : null,
          ibkrCash: saved.ibkrCash === null ? Prisma.DbNull : json(saved.ibkrCash),
          ...calculatePositionValue({
            quantity: saved.quantity,
            avgCostUsd: saved.avgCostUsd,
            currentPriceUsd: row.asset.currentPriceUsd,
          }),
        },
      });
    }
    requireIbkr(
      hash((await rowsFor(tx, userId, location)).map(checkpoint)) === hash(before),
      `${location} restoration readback differs`
    );
    await noteCostChanges(
      tx,
      userId,
      run.id,
      before.flatMap((saved) => {
        const current = rows.find((p) => p.id === saved.id)!;
        if (isBrokerCash(current, location)) return [];
        return [
          {
            positionId: saved.id,
            currency: saved.costCurrency ?? current.costCurrency ?? saved.asset.nativeCurrency,
            previous: current.avgCostNative,
            next: saved.avgCostNative,
            source: 'restore' as const,
          },
        ];
      })
    );
    await tx.ibkrSyncRun.update({
      where: { id: run.id, userId },
      data: { restoredAt: new Date() },
    });
  }
  const after = run.after as unknown as Checkpoint[];
  const review = before.map((saved) => {
    const current = after.find((p) => p.id === saved.id)!;
    return {
      id: saved.id,
      symbol: saved.asset.symbol,
      cash: saved.asset.category === 'CASH',
      previousQuantity: current.quantity,
      quantity: saved.quantity,
      previousAvgCostNative: current.avgCostNative,
      avgCostNative: saved.avgCostNative,
      costCurrency: saved.costCurrency ?? current.costCurrency,
    };
  });
  return { applied: apply, runId: run.id, before, after: run.after, review };
}

/**
 * True when the saved rows at the run's location still equal the run's `after` checkpoint.
 * A second read, outside the transaction that wrote them.
 */
export async function ibkrRunMatchesSavedRows(
  userId: string,
  runId: string,
  location: SyncLocation = IBKR
): Promise<boolean> {
  return navTransaction(async (tx) => {
    const run = await tx.ibkrSyncRun.findFirst({
      where: { id: runId, userId, storageLocation: location },
    });
    if (!run || run.restoredAt) return false;
    return hash((await rowsFor(tx, userId, location)).map(checkpoint)) === hash(run.after);
  });
}

/**
 * How the saved rows at a location relate to that location's newest run. The automatic
 * sync saves only from `current`. `none`: no run yet. `edited`: the newest run was undone,
 * or the rows changed after it (an owner edit, a new row or a removed row).
 */
export type LatestRunState = 'current' | 'edited' | 'none';

export async function latestRunState(
  tx: Tx,
  userId: string,
  location: SyncLocation
): Promise<LatestRunState> {
  const run = await tx.ibkrSyncRun.findFirst({
    where: { userId, storageLocation: location },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { after: true, restoredAt: true },
  });
  if (!run) return 'none';
  if (run.restoredAt) return 'edited';
  return hash(await savedCheckpoints(tx, userId, location)) === hash(run.after)
    ? 'current'
    : 'edited';
}

/** The owner's saved rows at a location, as a run's checkpoint stores them. */
export async function savedCheckpoints(tx: Tx, userId: string, location: SyncLocation) {
  return (await rowsFor(tx, userId, location)).map(checkpoint);
}

export async function ibkrRuns(userId: string, location: SyncLocation = IBKR) {
  return prisma.ibkrSyncRun.findMany({
    where: { userId, storageLocation: location },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: { id: true, kind: true, createdAt: true, restoredAt: true },
  });
}
