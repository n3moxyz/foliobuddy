import { staleMarginMs, type LatestRunState } from '../ibkrSyncService.js';
import type { HeldPreview } from './brokerSyncSession.js';
import type { BrokerResult } from './credentialStore.js';
import type { BrokerSnapshot } from './snapshot.js';
import { QUANTITY_TOLERANCE, VENUE_SUFFIX } from './snapshotComparison.js';

/**
 * Which previewed changes the daily automatic sync may save with no one watching. Money
 * data: anything not clearly routine waits for the owner's review, and the run saves
 * nothing.
 *
 * Routine (saved): the saved rows still equal the location's newest sync run, and every
 * holding row the preview changes was linked by an earlier sync, stays open, and any
 * quantity change equals the net of the broker's own trades in it since that row's last
 * sync. Average costs and the cash balances are routine on such rows, because the
 * reconcile takes them straight from the broker, within the cost bound below.
 *
 * Needs review (nothing saved):
 * - `edited`: the newest sync run at the location was undone, or the rows changed after it,
 *   for example an owner edit. A save would overwrite the owner's records.
 * - `refused`: the reconcile refused the read. That covers a broker holding with no
 *   matching row, an unlinked row the broker lacks, a missing or ambiguous cash row, an
 *   unsupported row or currency, and a missing holding without complete sale evidence.
 * - `new-link`: the preview would link a row to its broker contract for the first time, or
 *   no sync run exists at the location yet.
 * - `closes`: the preview would set an open holding to zero.
 * - `custody`: a quantity changes on an asset that also has a "Held for Others" row at the
 *   same location. The broker's total may include the shares held for others.
 * - `unexplained-quantity`: a quantity change the broker's trade list does not account for,
 *   such as a split, shares moved between accounts, or trade history that no longer reaches the last sync.
 * - `cost-jump`: an average cost moves by more than COST_JUMP_LIMIT on a row with no trade
 *   since its last sync, or becomes zero.
 */

export const REVIEW_REASONS = [
  'edited',
  'refused',
  'new-link',
  'closes',
  'custody',
  'unexplained-quantity',
  'cost-jump',
  'unverified',
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export type AutoSyncDecision = { routine: true } | { routine: false; reason: ReviewReason };

/** Largest relative average-cost change saved on a row with no trade since its last sync. */
export const COST_JUMP_LIMIT = 0.1;

/**
 * Currencies of venues that open before midnight US/Eastern: Tokyo, Seoul, Taipei and
 * Singapore. IBKR dates their fills on the next trade date, so a Flex report leaves out a
 * fill from up to 5 hours before its close, and the next report lists it. Only these
 * currencies need the wider Flex window. Other venues' fills in that window were already in
 * the earlier report, so the wider window would count them twice.
 */
export const NEXT_TRADE_DATE_CURRENCIES: ReadonlySet<string> = new Set([
  'JPY',
  'KRW',
  'TWD',
  'SGD',
]);

/** What the run reads from the database, next to the preview. */
export interface AutoSyncFacts {
  /** How the saved rows relate to the location's newest sync run (latestRunState). */
  latest: LatestRunState;
  /** Assets that also have a "Held for Others" row at the same storage location. */
  custodyAssetIds: ReadonlySet<string>;
}

/** The checkpoint fields the decision reads. reconcileIbkrInTransaction writes them. */
interface CheckpointView {
  id: string;
  assetId: string;
  quantity: number;
  ibkrContractId: number | null;
  ibkrSyncedAt: string | null;
  asset: { symbol: string; nativeCurrency: string };
}

type ReviewChange = HeldPreview['review'][number];

function checkpoints(value: unknown): CheckpointView[] {
  return Array.isArray(value) ? (value as CheckpointView[]) : [];
}

/**
 * The starts of the trade windows that may explain a row's change. Each window ends at the
 * snapshot's asOf. A Flex row in a next-trade-date currency also has the window from
 * staleMarginMs before its last sync.
 */
function windowStarts(snapshot: BrokerSnapshot, row: CheckpointView): number[] {
  const lastSync = Date.parse(row.ibkrSyncedAt ?? '');
  const late =
    snapshot.source === 'ibkr-flex' && NEXT_TRADE_DATE_CURRENCIES.has(row.asset.nativeCurrency);
  return late ? [lastSync, lastSync - staleMarginMs(snapshot)] : [lastSync];
}

/** The broker's trades in one stock in (since, asOf]. */
function tradesSince(snapshot: BrokerSnapshot, row: CheckpointView, since: number) {
  const code = row.asset.symbol.replace(VENUE_SUFFIX, '');
  const asOf = Date.parse(snapshot.asOf);
  return snapshot.executions.filter((e) => {
    const at = Date.parse(e.date);
    return e.symbol === code && e.currency === row.asset.nativeCurrency && at > since && at <= asOf;
  });
}

/** True when the trades since the row's last sync explain its quantity change. */
function quantityExplained(snapshot: BrokerSnapshot, before: CheckpointView, next: number) {
  const delta = next - before.quantity;
  if (Math.abs(delta) <= QUANTITY_TOLERANCE) return true;
  const from = snapshot.executionsFrom ? Date.parse(snapshot.executionsFrom) : NaN;
  return windowStarts(snapshot, before).some((since) => {
    if (!Number.isFinite(since) || !Number.isFinite(from) || from > since) return false;
    const net = tradesSince(snapshot, before, since).reduce(
      (sum, e) => sum + (e.side === 'BUY' ? e.quantity : -e.quantity),
      0
    );
    return Math.abs(net - delta) <= QUANTITY_TOLERANCE;
  });
}

/** True when the row's average cost moved further than a no-trade day allows. */
function costJumps(snapshot: BrokerSnapshot, before: CheckpointView, change: ReviewChange) {
  const previous = change.previousAvgCostNative;
  const next = change.avgCostNative;
  if (previous === next) return false;
  if (next == null || !(next > 0)) return true;
  const since = Math.min(...windowStarts(snapshot, before));
  if (Number.isFinite(since) && tradesSince(snapshot, before, since).length > 0) return false;
  if (previous == null || !(previous > 0)) return true;
  return Math.abs(next - previous) / previous > COST_JUMP_LIMIT;
}

/** Decides from the snapshot, its preview and the facts alone. Reads and writes nothing. */
export function classifyAutoSync(
  snapshot: BrokerSnapshot,
  preview: HeldPreview,
  facts: AutoSyncFacts
): AutoSyncDecision {
  if (facts.latest === 'edited') return { routine: false, reason: 'edited' };
  if (facts.latest === 'none') return { routine: false, reason: 'new-link' };
  const before = checkpoints(preview.backup.before);
  const after = checkpoints(preview.backup.after);
  for (const change of preview.review) {
    if (change.cash) continue;
    const old = before.find((row) => row.id === change.id);
    const next = after.find((row) => row.id === change.id);
    if (!old || !next) return { routine: false, reason: 'refused' };
    if (old.ibkrContractId == null || !old.ibkrSyncedAt)
      return { routine: false, reason: 'new-link' };
    if (old.ibkrContractId !== next.ibkrContractId) return { routine: false, reason: 'new-link' };
    if (old.quantity > QUANTITY_TOLERANCE && next.quantity <= QUANTITY_TOLERANCE)
      return { routine: false, reason: 'closes' };
    const moved = Math.abs(next.quantity - old.quantity) > QUANTITY_TOLERANCE;
    if (moved && facts.custodyAssetIds.has(old.assetId))
      return { routine: false, reason: 'custody' };
    if (!quantityExplained(snapshot, old, next.quantity))
      return { routine: false, reason: 'unexplained-quantity' };
    if (costJumps(snapshot, old, change)) return { routine: false, reason: 'cost-jump' };
  }
  // Exactly one cash row: reconcile requires it, so a preview without one is not routine.
  if (preview.review.filter((change) => change.cash).length !== 1)
    return { routine: false, reason: 'refused' };
  return { routine: true };
}

/** Connection results the owner fixes in Settings: reconnect, or a new token or query. */
const RECONNECT_RESULTS: ReadonlySet<BrokerResult> = new Set<BrokerResult>([
  'token-expired',
  'token-invalid',
  'ip-changed',
  'query-invalid',
  'not-read-only',
  'forbidden',
  'account',
  'account-changed',
  'unreadable',
  'denied',
  'login-expired',
]);

/** True when a failed read needs the owner to reconnect or fix the connection in Settings. */
export function needsReconnect(result: BrokerResult): boolean {
  return RECONNECT_RESULTS.has(result);
}
