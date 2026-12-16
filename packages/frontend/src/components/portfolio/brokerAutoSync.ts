import { api } from '@/lib/api';
import { IBKR_FLEX_QUERY_KEY, flexResult } from '@/lib/ibkrFlex';
import { TIGER_QUERY_KEY } from '@/lib/tiger';
import type {
  AutoSyncConnector,
  AutoSyncRun,
  BrokerSyncReviewRow,
  BrokerSyncRun,
  IbkrFlexStatus,
  TigerStatus,
  TigerSyncResult,
  TigerSyncStatus,
} from '@/lib/types';
import { formatDateTime } from '@/lib/utils';
import { TIGER_RUNS_QUERY_KEY, TIGER_SYNC_QUERY_KEY, tigerSyncFailure } from './tigerSync';

/** The last daily sync of each connection. Portfolio and Settings share it. */
export const AUTO_SYNC_QUERY_KEY = ['brokers', 'sync', 'status'] as const;
/** The review polls the server this often while it reads the broker. */
export const BROKER_REVIEW_POLL_MS = 3_000;
/** The IBKR checkpoints. The IBKR cash editor lists the same runs under this key. */
export const IBKR_RUNS_QUERY_KEY = ['ibkr-runs'] as const;
const IBKR_FLEX_SYNC_QUERY_KEY = ['brokers', 'ibkr-flex', 'sync'] as const;

/**
 * One broker the daily sync covers: how its review reads, saves and cancels, and where its
 * saved syncs are. Both reviews keep the broker data on the server.
 */
export interface BrokerReview {
  connector: AutoSyncConnector;
  broker: 'IBKR' | 'Tiger';
  /** The Settings connection the owner reconnects, in words. */
  connection: string;
  statusQueryKey: readonly unknown[];
  getStatus: () => Promise<IbkrFlexStatus | TigerStatus>;
  syncQueryKey: readonly unknown[];
  runsQueryKey: readonly unknown[];
  getSync: () => Promise<TigerSyncStatus>;
  /** Adds the account's cash record when it is missing, then asks for a fresh preview. */
  start: () => Promise<TigerSyncStatus>;
  apply: (previewState: string) => Promise<TigerSyncResult>;
  cancel: () => Promise<void>;
  failure: (status: { result?: string; message?: string }) => string;
  getRuns: () => Promise<BrokerSyncRun[]>;
  restore: (
    runId: string,
    action: 'preview' | 'apply'
  ) => Promise<{ review: BrokerSyncReviewRow[] }>;
}

export const IBKR_REVIEW: BrokerReview = {
  connector: 'ibkr-flex',
  broker: 'IBKR',
  connection: 'IBKR Flex',
  statusQueryKey: IBKR_FLEX_QUERY_KEY,
  getStatus: api.getIbkrFlexStatus,
  syncQueryKey: IBKR_FLEX_SYNC_QUERY_KEY,
  runsQueryKey: IBKR_RUNS_QUERY_KEY,
  getSync: api.getIbkrFlexSync,
  start: async () => {
    await api.createIbkrCashPosition();
    return api.previewIbkrFlexSync();
  },
  apply: api.applyIbkrFlexSync,
  cancel: api.cancelIbkrFlexSync,
  failure: (status) =>
    status.message ??
    flexResult(status.result)?.text.replace(/Check again/g, 'Sync again') ??
    'The IBKR sync stopped. Sync again later.',
  getRuns: api.getIbkrRuns,
  restore: api.restoreIbkr,
};

export const TIGER_REVIEW: BrokerReview = {
  connector: 'tiger-oauth',
  broker: 'Tiger',
  connection: 'Tiger',
  statusQueryKey: TIGER_QUERY_KEY,
  getStatus: api.getTigerStatus,
  syncQueryKey: TIGER_SYNC_QUERY_KEY,
  runsQueryKey: TIGER_RUNS_QUERY_KEY,
  getSync: api.getTigerSync,
  start: async () => {
    await api.createTigerCashPosition();
    return api.previewTigerSync();
  },
  apply: api.applyTigerSync,
  cancel: api.cancelTigerSync,
  failure: tigerSyncFailure,
  getRuns: async () => (await api.getTigerSyncRuns()).runs,
  restore: api.restoreTigerSync,
};

export interface AutoSyncLine {
  text: string;
  /** A reconnect asks the owner to act in Settings. Every other result is a quiet note. */
  tone: 'muted' | 'warning';
}

/** The muted line under a broker group: when the daily sync last ran, and what it did. */
export function autoSyncLine(run: AutoSyncRun | null, review: BrokerReview): AutoSyncLine {
  const muted = (text: string): AutoSyncLine => ({ text, tone: 'muted' });
  if (!run) return muted('Daily sync has not run yet');
  const at = formatDateTime(run.at);
  switch (run.result) {
    case 'running':
      return muted('Daily sync is running');
    case 'synced':
      return muted(`Synced daily · ${at}`);
    case 'no-change':
      return muted(
        run.reason === 'stale' || run.reason === 'already-saved'
          ? `Nothing new from ${review.broker} · ${at}`
          : `Synced daily, no changes · ${at}`
      );
    case 'needs-review':
      return muted(
        run.needsReview ? `Daily sync needs review · ${at}` : `Daily sync reviewed · ${at}`
      );
    case 'reconnect':
      return { text: `Reconnect ${review.connection} in Settings`, tone: 'warning' };
    default:
      return muted(`Daily sync failed · ${at}. It runs again tomorrow.`);
  }
}

/** Why the daily sync left changes for review, keyed by the server's fixed codes. */
const REVIEW_REASONS: Record<string, string> = {
  'new-link': 'A holding would be linked to the broker for the first time.',
  closes: 'A holding would close.',
  'unexplained-quantity': 'A share count changed, and no trade in the report explains it.',
  refused: 'FolioBuddy could not match the broker data to your records.',
};

/** The notice on a broker group whose daily sync waits for review. */
export function autoSyncReviewNotice(run: AutoSyncRun, review: BrokerReview): string {
  if (run.reason === 'unverified')
    return `The daily ${review.broker} sync saved, but a record changed before FolioBuddy could check it. Review your ${review.broker} holdings.`;
  const why = (run.reason && REVIEW_REASONS[run.reason]) ?? 'Some changes need your review.';
  return `${why} The daily ${review.broker} sync saved nothing.`;
}
