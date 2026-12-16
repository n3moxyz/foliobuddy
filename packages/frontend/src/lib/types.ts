export * from '@foliobuddy/shared';

export interface NativeReconciliationResult {
  state?: string;
  backup?: unknown;
  applied: boolean;
  review: Array<{
    symbol: string;
    quantity: number;
    recordedAvgCostUsd: number;
    avgCostNative: number | null;
    costCurrency: string | null;
    avgCostUsd?: number;
    costFxAsOf?: string;
    nativeHistoryRows?: number;
    initialRowAdded?: boolean;
  }>;
}

export interface IbkrReconciliationResult {
  state?: string;
  backup: unknown;
  applied: boolean;
  unchanged: boolean;
  runId?: string;
  cash: import('@foliobuddy/shared').IbkrCashSnapshot;
  review: Array<{
    id: string;
    symbol: string;
    cash: boolean;
    previousQuantity: number;
    quantity: number;
    previousAvgCostNative: number | null;
    avgCostNative: number | null;
    costCurrency: string | null;
    avgCostUsd: number;
    recordedAvgCostUsd: number;
  }>;
}
export interface IbkrSyncRun {
  id: string;
  kind: 'sync' | 'cash';
  createdAt: string;
  restoredAt: string | null;
}

export interface IbkrDeviceEnrollment {
  version: 1;
  deviceId: string;
  cashPositionId: string;
  name: string;
  publicKey: string;
  connectorFingerprint: string;
  audience: string;
  createdAt: string;
  signature: string;
}

/** How one Flex report compared with the closest Codex sync (Phase 2 step 3). */
export type FlexComparisonResult = 'match' | 'explained' | 'differs';

export interface FlexHoldingDifference {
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

export interface FlexCashDifference {
  currency: string;
  flex: number | null;
  codex: number | null;
  explained: boolean;
}

export interface FlexExecutionDifference {
  /** The read that lists this trade. The other read lacks it. */
  onlyIn: 'flex' | 'codex';
  symbol: string;
  currency: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  date: string;
}

/** A note for each change an IBKR sync or restore made to a holding's native average cost. */
export interface PositionCostChange {
  id: string;
  currency: string;
  previousAvgCostNative: number | null;
  avgCostNative: number | null;
  /** `statement`: IBKR's statement cost. `live`: IBKR's live average. `restore`: a sync undone. */
  source: 'statement' | 'live' | 'restore';
  /** The statement's close, for `statement`. */
  statementAsOf: string | null;
  createdAt: string;
}

export interface FlexComparison {
  id: string;
  /** The Flex report's close: 23:59:59 US/Eastern on the report date. */
  flexAsOf: string;
  codexAsOf: string;
  result: FlexComparisonResult;
  createdAt: string;
  details: {
    version: 1;
    tradesBetween: number;
    compared: { holdings: number; currencies: number; executions: number };
    /** Complete counts. Each list below holds at most 50 rows. */
    counts: { holdings: number; cash: number; executions: number; unexplained: number };
    holdings: FlexHoldingDifference[];
    cash: FlexCashDifference[];
    executions: FlexExecutionDifference[];
  };
}

/**
 * Settings → IBKR Flex connection, from `GET /brokers/ibkr-flex`. The server never returns
 * the token: only its last 4 characters, the expiry and the last check.
 */
export interface IbkrFlexStatus {
  /** False when the server has no broker key, so connections are off. */
  available: boolean;
  connected?: boolean;
  /** A check is queued or running on the server. */
  testing?: boolean;
  tokenLast4?: string;
  /** Set by the first successful check. Later tokens must read the same account. */
  accountIdLast4?: string | null;
  /** `YYYY-MM-DD`, as the user read it in IBKR. */
  expiresOn?: string | null;
  /** `ok`, or a fixed code naming why the last check failed. */
  lastResult?: string | null;
  lastResultAt?: string | null;
}

/**
 * A Tiger device login the server is running. The short code, Tiger's link and the last 4
 * characters of each account only.
 */
export type TigerLogin =
  | { state: 'pending'; userCode: string; verificationUri: string; expiresAt: string }
  /** Tiger granted several accounts. The user chooses one by its position in `accounts`. */
  | { state: 'choosing'; choiceId: string; accounts: { last4: string }[]; expiresAt: string }
  /** `reason` is a fixed code naming why the last login did not connect. */
  | { state: 'failed'; reason: string };

/**
 * `GET /brokers/tiger`: the user's read-only Tiger connection. No response ever returns a
 * token: only the account's last 4 characters, the reconnect-by date and the last check.
 */
export interface TigerStatus {
  /** False when the server has no broker key or no Tiger client id, so Tiger is off. */
  available: boolean;
  connected?: boolean;
  /** A check is queued or running on the server. */
  testing?: boolean;
  accountIdLast4?: string | null;
  /** `YYYY-MM-DD`: Tiger ends the access around this date unless the user reconnects. */
  expiresOn?: string | null;
  /** `ok`, or a fixed code naming why the last check failed. */
  lastResult?: string | null;
  lastResultAt?: string | null;
  login?: TigerLogin | null;
  /** False when this user may not connect or sync Tiger: the server limits both to the owner. */
  canConnect?: boolean;
}

/** One row of a broker sync review: what a sync or a restore changes on one record. */
export interface BrokerSyncReviewRow {
  id: string;
  symbol: string;
  /** True for the account's cash record. Its quantity is net cash in USD. */
  cash: boolean;
  previousQuantity: number;
  quantity: number;
  previousAvgCostNative: number | null;
  avgCostNative: number | null;
  costCurrency: string | null;
}

/**
 * The Tiger sync that waits on the server. `ready` is a preview to review: saving it sends
 * back `previewState`. The broker data itself stays on the server.
 */
export type TigerSyncStatus =
  | { state: 'idle' | 'reading' }
  | { state: 'failed'; result?: string; message?: string }
  | {
      state: 'ready';
      previewState: string;
      asOf: string;
      expiresAt: string;
      unchanged: boolean;
      review: BrokerSyncReviewRow[];
      cash: import('@foliobuddy/shared').IbkrCashSnapshot;
    };

export interface TigerSyncResult {
  applied: true;
  /** False when the saved records no longer matched the checkpoint at a second read. */
  verified: boolean;
  runId: string;
  unchanged: boolean;
  review: BrokerSyncReviewRow[];
  cash: import('@foliobuddy/shared').IbkrCashSnapshot;
}

export interface BrokerSyncRun {
  id: string;
  kind: string;
  createdAt: string;
  restoredAt: string | null;
}

/** The IBKR review: the same server-held preview as Tiger, read from one Flex report. */
export type IbkrFlexSyncStatus = TigerSyncStatus;
export type IbkrFlexSyncResult = TigerSyncResult;

/** A broker connection that FolioBuddy syncs by itself once a day. */
export type AutoSyncConnector = 'ibkr-flex' | 'tiger-oauth';

/** The last daily automatic sync of one connection, from `GET /brokers/sync/status`. */
export interface AutoSyncRun {
  result: 'running' | 'synced' | 'no-change' | 'needs-review' | 'reconnect' | 'failed';
  /** A fixed code naming why, or null. Never broker data. */
  reason: string | null;
  at: string;
  /** The saved sync, when this run saved one. */
  runId: string | null;
  /** The run left changes for the owner to save or dismiss. */
  needsReview: boolean;
}

export type AutoSyncStatus =
  | { available: false }
  | { available: true; connectors: Record<AutoSyncConnector, AutoSyncRun | null> };

export interface IbkrSyncDevice {
  deviceId: string;
  cashPositionId: string;
  name: string;
  keyFingerprint: string;
  connectorFingerprint: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string | null;
  lastVerifiedAt: string | null;
  lastCapturedAt: string | null;
  lastStatus: 'authorized' | 'running' | 'verified' | 'failed';
  lastError: string | null;
  blocked: boolean;
  lastChanges: Array<{
    kind: 'quantity' | 'native-average' | 'cash';
    symbol?: string;
    currency?: string;
    previous: number | null;
    current: number | null;
  }>;
}

export interface IbkrSyncRequest {
  id: string;
  deviceName: string;
  status: 'queued' | 'running' | 'verified' | 'failed' | 'blocked' | 'expired';
  error: string | null;
  capturedAt: string | null;
  unchanged: boolean | null;
}

// -- Frontend-only types --

/** Time-period selector used by PortfolioChart and BenchmarkComparisonChart */
export type TimePeriod = '7D' | '1M' | '3M' | '1Y' | 'YTD' | 'Max';

/** A single item in a position/trade bulk-import result (frontend display) */
export type PositionImportResultItem = {
  success: boolean;
  symbol: string;
  error?: string;
};

/** A single item in a snapshot bulk-import result (frontend display) */
export type SnapshotImportResultItem = {
  success: boolean;
  timestamp: string;
  error?: string;
};

export interface ParsedStatementHolding {
  symbol: string;
  name: string;
  isin: string;
  nativeCurrency: string;
  units: number;
  avgCostNative: number;
  navNative: number;
  navUsd: number;
  currentValueNative: number;
  totalCostNative: number;
  totalCostUsd: number;
  fxRateToUsd: number | null;
  navAsOfDate: string | null;
  yahooSymbol: string | null;
}

export interface ParsedStatementResponse {
  broker: string;
  periodEnd: string | null;
  holdings: ParsedStatementHolding[];
}

// -- News tab (GET /news) --

export type NewsSourceTier = 1 | 2 | 3 | 4;
export type NewsImportance = 'high' | 'medium' | 'low';
export type NewsSourceKind = 'article' | 'x_post';

export interface NewsItem {
  id: string;
  /** Headline, or the post's text for an X post */
  title: string;
  /** Outlet name, or "@handle" for an X post */
  publisher: string;
  url: string;
  publishedAt: string | null;
  /** Absent from a pre-X backend during the deploy window: treat as "article" */
  sourceKind?: NewsSourceKind;
  /** 1 = primary/authoritative … 4 = low-confidence or unrated */
  sourceTier: NewsSourceTier;
  /** Interpretable source label ("Primary source", "Trusted press", "Anchor source", …); null when unrated */
  sourceLabel: string | null;
  primarySource: boolean;
  /** Likely decision relevance from the headline — never verified truth */
  importance: NewsImportance;
  eventType: string;
  /** Every holding the clustered story touches, most relevant first */
  affectedSymbols: string[];
  /** Concise user-safe explanations — no values, no scoring weights */
  rankingReasons: string[];
}

export interface AssetNewsGroup {
  assetId: string;
  symbol: string;
  name: string;
  category: string;
  /** True when the asset is only present via an open trade, not a held position */
  openTradeOnly: boolean;
  items: NewsItem[];
  /** Feed stories touching this holding, incl. ones filed under a bigger holding.
   *  Optional only for a pre-search backend during the deploy window. */
  storyCount?: number;
}

export type NewsBucket = 'crypto' | 'equities';

/** Every holding with a news feed — powers holding search and the quiet list. */
export interface NewsHolding {
  assetId: string;
  symbol: string;
  name: string;
  category: string;
  bucket: NewsBucket;
  openTradeOnly: boolean;
  /** Feed stories touching this holding; 0 when quiet or not loaded */
  storyCount: number;
  /** False when the holding was past the feed's fetch cap — its own page still loads its news */
  loaded: boolean;
}

export interface PortfolioNewsResponse {
  /** Highest-ranked genuinely material stories; empty on quiet days */
  topStories: NewsItem[];
  crypto: AssetNewsGroup[];
  equities: AssetNewsGroup[];
  macro: NewsItem[];
  /** Largest holding first. Optional only for a pre-search backend during the deploy window. */
  holdings?: NewsHolding[];
  fetchedAt: string;
}

/** GET /news/asset/:assetId — every story touching one holding */
export interface AssetNewsResponse {
  holding: Omit<NewsHolding, 'storyCount' | 'loaded'>;
  /** Newest first; undated stories last */
  items: NewsItem[];
  windowDays: number;
  fetchedAt: string;
}

/** AI summary of a Top story, produced from the retrieved article body */
export interface NewsEnrichment {
  id: string;
  summary: string;
  whyItMatters: string;
  provenance: 'article';
  confidence: 'high' | 'moderate' | 'low';
  enrichedAt: string;
}

export interface NewsEnrichmentResponse {
  /** False when the backend has no ANTHROPIC_API_KEY — stop polling */
  enabled: boolean;
  enrichments: Record<string, NewsEnrichment>;
}

export type NewsFeedbackReason = 'not_relevant' | 'poor_source';

/** Story metadata only — never portfolio values */
export interface NewsFeedbackPayload {
  storyId: string;
  title: string;
  publisher?: string;
  eventType?: string;
  importance?: NewsImportance;
  symbol?: string;
  reason: NewsFeedbackReason;
}
