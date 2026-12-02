import { z } from 'zod';
import { AppError } from '../../middleware/errorHandler.js';

/**
 * The one shape every read-only broker connector produces. Reconciliation reads only this,
 * so a new connector maps its broker's data here and reuses the existing review, apply,
 * checkpoint and restore steps. See docs/plans/2026-12-01-read-only-broker-connectors.md.
 *
 * Keep constraints no stricter than a connector's own validated input, or moving it onto
 * this shape would reject data that passes today. The one deliberate exception: values
 * that cannot be real (a zero FX rate or quantity) are rejected here.
 */
export const BROKER_SOURCES = ['ibkr-codex', 'ibkr-flex', 'tiger-oauth', 'statement'] as const;
export const BROKER_STORAGE_LOCATIONS = ['IBKR', 'Tiger'] as const;

const MAX_CONTRACT_ID = 2147483647; // Position.ibkrContractId is a 32-bit Int
const instant = z.string().datetime();
const currency = z.string().regex(/^[A-Z]{3}$/);
const amount = z.number().finite();

const holdingSchema = z.object({
  /** The broker's numeric contract id (IBKR conid). */
  instrumentId: z.number().int().positive().max(MAX_CONTRACT_ID),
  /** Yahoo Finance ticker, for example `7203.T`. Matches a FolioBuddy asset's provider id. */
  yahooSymbol: z.string().regex(/^[A-Z0-9.^-]{1,120}$/),
  currency,
  /** Open quantity. Connectors leave out closed (zero) rows. */
  quantity: amount.positive(),
  avgCostNative: amount.min(0),
  assetClass: z.literal('STK'),
});

const cashSchema = z.object({
  baseCurrency: currency,
  /** Total cash in the account's base currency. Debt is negative. */
  baseCash: amount,
  baseToUsd: amount.positive(),
  netCashUsd: amount,
  balances: z
    .array(z.object({ currency, cashBalance: amount, fxRateToUsd: amount.positive() }))
    .max(40),
});

const executionSchema = z.object({
  id: z.string().min(1).max(100),
  /** The broker's own ticker code, without a Yahoo exchange suffix. */
  symbol: z.string().min(1).max(40),
  currency,
  side: z.enum(['BUY', 'SELL']),
  quantity: amount.positive(),
  date: instant,
});

export const brokerSnapshotSchema = z
  .object({
    version: z.literal(1),
    source: z.enum(BROKER_SOURCES),
    storageLocation: z.enum(BROKER_STORAGE_LOCATIONS),
    /** When the connector started reading. Newer saved syncs make the snapshot stale. */
    readStartedAt: instant,
    /** When the broker's data is valid. For a daily report this is the report's close. */
    asOf: instant,
    holdings: z.array(holdingSchema).max(100),
    cash: cashSchema,
    executions: z.array(executionSchema).max(2000),
    /** Start of complete execution coverage, when the broker gives less than the default. */
    executionsFrom: instant.optional(),
    /**
     * The last 4 characters of the broker account id, when the connector reads one. A saved
     * credential binds to it, so a report from another account is refused.
     */
    accountRef: z
      .string()
      .regex(/^[A-Za-z0-9]{4}$/)
      .optional(),
  })
  .superRefine((snapshot, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (Date.parse(snapshot.readStartedAt) > Date.parse(snapshot.asOf))
      issue('readStartedAt must not be after asOf');
    const ids = snapshot.holdings.map((h) => h.instrumentId);
    if (new Set(ids).size !== ids.length) issue('Duplicate broker contracts');
    const executionIds = snapshot.executions.map((e) => e.id);
    if (new Set(executionIds).size !== executionIds.length) issue('Duplicate broker executions');
    const currencies = snapshot.cash.balances.map((b) => b.currency);
    if (new Set(currencies).size !== currencies.length) issue('Duplicate cash currencies');
    if (snapshot.executionsFrom) {
      const from = Date.parse(snapshot.executionsFrom);
      if (from > Date.parse(snapshot.readStartedAt))
        issue('Execution coverage must start before the read');
      if (snapshot.executions.some((e) => Date.parse(e.date) < from))
        issue('An execution falls before its coverage start');
    }
  });

export type BrokerSnapshot = z.infer<typeof brokerSnapshotSchema>;
export type BrokerHolding = BrokerSnapshot['holdings'][number];

/**
 * A connector that reads one broker account with a credential the broker limits to reading.
 * It returns a snapshot that already passed {@link parseBrokerSnapshot}. It never writes.
 */
export interface BrokerConnector<Credential> {
  readonly source: (typeof BROKER_SOURCES)[number];
  fetchSnapshot(credential: Credential): Promise<BrokerSnapshot>;
}

/** Validates a connector's output. Broker detail never reaches the error message. */
export function parseBrokerSnapshot(raw: unknown): BrokerSnapshot {
  const parsed = brokerSnapshotSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      'The broker returned unsupported data for this sync. Review your account.',
      422
    );
  return parsed.data;
}
