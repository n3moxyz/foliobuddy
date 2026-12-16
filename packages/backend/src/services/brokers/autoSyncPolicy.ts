import { staleMarginMs } from '../ibkrSyncService.js';
import type { HeldPreview } from './brokerSyncSession.js';
import type { BrokerResult } from './credentialStore.js';
import type { BrokerSnapshot } from './snapshot.js';
import { QUANTITY_TOLERANCE, VENUE_SUFFIX } from './snapshotComparison.js';

/**
 * Which previewed changes the daily automatic sync may save with no one watching. Money
 * data: anything not clearly routine waits for the owner's review, and the run saves
 * nothing.
 *
 * Routine (saved): every holding row the preview changes was linked by an earlier sync,
 * stays open, and any quantity change equals the net of the broker's own trades in it
 * since that row's last sync. Average costs and the cash balances are routine on such
 * rows, because the reconcile takes them straight from the broker.
 *
 * Needs review (nothing saved):
 * - `refused`: the reconcile refused the read. That covers a broker holding with no
 *   matching row, an unlinked row the broker lacks, a missing or ambiguous cash row, an
 *   unsupported row or currency, and a missing holding without complete sale evidence.
 * - `new-link`: the preview would link a row to its broker contract for the first time.
 * - `closes`: the preview would set an open holding to zero.
 * - `unexplained-quantity`: a quantity change the broker's trade list does not account for,
 *   such as a split, shares moved between accounts, or trade history that no longer reaches the last sync.
 */

export const REVIEW_REASONS = [
  'refused',
  'new-link',
  'closes',
  'unexplained-quantity',
  'unverified',
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export type AutoSyncDecision = { routine: true } | { routine: false; reason: ReviewReason };

/** The checkpoint fields the decision reads. reconcileIbkrInTransaction writes them. */
interface CheckpointView {
  id: string;
  quantity: number;
  ibkrContractId: number | null;
  ibkrSyncedAt: string | null;
  asset: { symbol: string; nativeCurrency: string };
}

function checkpoints(value: unknown): CheckpointView[] {
  return Array.isArray(value) ? (value as CheckpointView[]) : [];
}

/** Net shares the broker's trades in one stock added in (since, asOf]. */
function netTraded(snapshot: BrokerSnapshot, row: CheckpointView, since: number): number {
  const code = row.asset.symbol.replace(VENUE_SUFFIX, '');
  const asOf = Date.parse(snapshot.asOf);
  return snapshot.executions
    .filter((e) => {
      const at = Date.parse(e.date);
      return (
        e.symbol === code && e.currency === row.asset.nativeCurrency && at > since && at <= asOf
      );
    })
    .reduce((net, e) => net + (e.side === 'BUY' ? e.quantity : -e.quantity), 0);
}

/**
 * True when the trades since the row's last sync explain its quantity change. A Flex
 * report may date a late Asian fill after its close (staleMarginMs). So for Flex, trades
 * from the window before the last close also count, and either window may explain it.
 */
function quantityExplained(snapshot: BrokerSnapshot, before: CheckpointView, next: number) {
  const delta = next - before.quantity;
  if (Math.abs(delta) <= QUANTITY_TOLERANCE) return true;
  const lastSync = Date.parse(before.ibkrSyncedAt ?? '');
  const from = snapshot.executionsFrom ? Date.parse(snapshot.executionsFrom) : NaN;
  const windows = [lastSync, lastSync - staleMarginMs(snapshot)];
  return windows.some(
    (since) =>
      Number.isFinite(since) &&
      Number.isFinite(from) &&
      from <= since &&
      Math.abs(netTraded(snapshot, before, since) - delta) <= QUANTITY_TOLERANCE
  );
}

/** Decides from the snapshot and its preview alone. Never reads or writes the database. */
export function classifyAutoSync(snapshot: BrokerSnapshot, preview: HeldPreview): AutoSyncDecision {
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
    if (!quantityExplained(snapshot, old, next.quantity))
      return { routine: false, reason: 'unexplained-quantity' };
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
