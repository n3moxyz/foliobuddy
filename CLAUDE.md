# CLAUDE.md

> **Maintenance rules**:
>
> - **Self-update**: update file when patterns, key files, commands, gotchas, or env vars change.
> - **Sync with AGENTS.md**: Mirror changes to both files (only title + agent name differ); keep each under 35,000 characters.
> - **FORET.md**: after significant changes, add features/fixes/lessons/tech changes (keep conversational tone).

## Publication authorization

A request to implement or fix FolioBuddy includes authorization for the normal publication sequence:
commit, push, open or update a PR, resolve review findings, merge after checks pass, and verify deployment.
Do not require a separate publication confirmation or a `/ship` invocation for that requested work.
This project authorization overrides the workspace's explicit publication gate for FolioBuddy implementation work.

Review-only requests do not authorize publication. Honor explicit release holds and requests to keep work local.
Separate approval rules for auth, access, payments, migrations, destructive changes, and unexpected live configuration changes still apply.

## Project Overview

**FolioBuddy** — personal portfolio dashboard tracking positions + net worth across crypto, equities, NFTs, + alts. Multi-user support with investor stake tracking.

## Tech Stack

- **Backend** (`packages/backend/`): Node.js + TS (ES2022), Express 4.18, Postgres (prod private host, local via Docker), Prisma 5.10, Clerk auth, node-cron 4, Zod
- **Frontend** (`packages/frontend/`): React 18 + TS, Vite 8, React Router v6, TanStack React Query (server state) + Zustand (client state), shadcn/ui + Radix + Tailwind 3.4, Recharts

## Key Files

### Backend

Under `packages/backend/`; full file map: [docs/CODEBASE.md](docs/CODEBASE.md#backend).

- `src/index.ts`: server, rate limiting, logger, FX job init, `/api/v1` prefix; `src/routes/`/`src/services/`/`src/middleware/`: endpoints/business logic/auth + errors; `src/lib/`: utilities.
- `src/__tests__/`: vitest unit + integration; `prisma/schema.prisma`: DB schema.
- `vitest.globalSetup.ts`: probe generated Prisma client in a child process; regenerate before tests if missing. Keep probe isolated so backend env cannot leak into workers.

### Frontend

Under `packages/frontend/src/`; full file map: [docs/CODEBASE.md](docs/CODEBASE.md#frontend).

- `App.tsx`: routing; `pages/`: Dashboard, Portfolio, Trades, News, History, Investors, Settings; `hooks/`: React Query; `stores/`: Zustand.
- `components/ui/`: shared primitives; `formatted-number-input.tsx` pure helpers live in `-utils.ts` for Fast Refresh.
- `Trades.tsx`: shared state + dialogs; `components/trades/`: table, detail, clipboard + lens UI/aggregation; `components/portfolio/`: position form UI/math, clipboard + storage options.
- Root `react-doctor.config.json`: React Doctor triage policy.

### Shared

- `packages/shared/src/types.ts` - Cross-package types, domain enums, `categoryGroup()`, position math helpers, `USD_SGD_FALLBACK_RATE`, `MAX_POSITIONS_PER_CATEGORY`. Frontend is only runtime consumer (see Gotchas: backend Docker isolation).

### E2E

- `playwright.config.ts` (Chromium only) + `e2e/smoke.spec.ts` (health, app load, auth redirect)

## First Run Setup

```bash
# 1. From root
npm install

# 2. Backend — fill DATABASE_URL, CLERK_SECRET_KEY, CLERK_PUBLISHABLE_KEY, ALLOWED_ORIGINS
cd packages/backend && cp .env.example .env && npx prisma migrate dev # creates tables

# 3. Frontend — fill VITE_API_URL, VITE_CLERK_PUBLISHABLE_KEY
cd ../frontend && cp .env.example .env

# 4. Run both (separate terminals): npm run dev in packages/backend + packages/frontend
```

## Commands

```bash
# Root; test = backend + frontend; build = all build/typecheck
npm install · npm audit (0 vulns) · npm test · npm run build
npm run format · npm run format:check # Prettier + scripts:check (bash -n, skips Windows) + domain:check (backend↔shared parity)
npm test --workspace=@foliobuddy/backend -- --coverage # full V8; same for frontend
# DB: Docker Desktop, Postgres 5433; db:sync uses SSH settings in backend .env.local (prod→local, prod untouched)
npm run db:local · npm run db:local:stop · npm run db:sync · npm run db:seed:scale # sanitized scale data
npm run db:sync -- --check # read-only connection checks, no data copy
npm run test:private-db # SSH restrictions and safe local restore regression checks
# packages/backend: dev 4001; packages/frontend: dev 4000
npm run dev · npm run build # both packages
npm run test · npx prisma migrate dev · npx prisma studio # backend only
npx -y react-doctor@0.1.4 packages/frontend --offline --full --fail-on none # optional advisory a11y/quality scan
npm run sandbox # signed-in real app, no Clerk: http://localhost:4100
npm run design-system && npm run design-system:check # claude.ai design-system artifact: scripts/design-system/README.md
```

## Private production database access

Keep the database on the backend's private Docker network, without host port mappings.
The Coolify public-access switch and Docker port mappings are separate controls.
Developer sync uses existing SSH access. GitHub checks use a separate restricted key
and fixed read-only commands. Never give that key shell or forwarding access.
See [the private database runbook](docs/solutions/2026-10-24-private-postgres-access.md).
Production workflows use separate GitHub OIDC identities and ephemeral Tailscale nodes on `main` only.
Production Check requires `CI_ISOLATION_TARGETS` to test blocked SSH access to both protected computers. Keep their addresses private.
Use the private destination secrets in DEPLOYMENT.md. Preserve OpenSSH host verification and the existing restricted key.
See [the private CI runbook](docs/solutions/2026-10-25-private-ci-access.md) before changing production access.

## Architecture

Static frontend (React + Vite) → HTTP + Clerk JWT → Express backend → Prisma → Postgres 17 (private network). Background jobs (node-cron): price refresh (every min), manager NAVs (startup + hourly :05), snapshots (daily 5am SGT / weekly Sun / monthly 1st), FX rates (startup/hourly).

## Key Patterns

### Auto-Create User

First-time Clerk users auto-create via `ensureUser` middleware.

### Snapshot System

Portfolio snapshots: daily/weekly/monthly/YTD returns + BTC/ETH outperformance. `User.snapshotHour` (int 0–23) + `User.snapshotTimezone` (IANA, must format in `Intl`), default `5`/`Asia/Singapore`; Zod-validated `GET/PATCH /users/me/preferences`. Hourly `0 * * * *` UTC selects users due in that tick (`lib/snapshotSchedule.ts`, mirrored by `history/snapshotTiming.ts`; skipped DST hours → first valid instant); WEEKLY local Sunday, MONTHLY local 1st. `Snapshot.scheduledLocalDate` + unique `(userId, snapshotType, scheduledLocalDate)` guards cross-instance duplicates; keep local-day pre-check. Returns stored `percent × 100`. `SnapshotPosition.assetId` (nullable, no FK) labels rows; older rows: symbol → owned position predating it → `category: null`. YTD anchor = current year's first snapshot (`timestamp >= Jan 1 UTC`, `portfolioService.getSummary()`), never unfiltered `findFirst orderBy:asc`. One-shot backfill: `scripts/backfill-equity-snapshots.ts`.

### Yahoo Search & Local-Currency Equities

Yahoo search IP-filters by region; `YahooFinanceProvider.search()` falls back to IP-neutral `/v7/finance/quote` for ticker-shaped queries without an exact match. Asset/ISIN searches skip yahoo-finance2 validation (`validateResult: false` + `searchQuotesOf`): its strict schema once emptied all name searches. Suffix→currency: `.SI`→SGD, `.T`→JPY, `.TW`/`.TWO`→TWD, `.KS`/`.KQ`→KRW, `.OL`→NOK; prefer primary exchanges over OTC/EU. Keep Kioxia/Oslo/StablecoinX tests in `YahooFinanceProvider*.test.ts`; story: FORET.md.

### Unit Trust Statement Parsers (PDF Import)

`POST /assets/parse-unit-trust-statement`: `pdf-parse` text in a worker (`pdfText.ts`, never the main thread: ≤30 pages, 5 s, one at a time; >1M chars → 422) → first successful broker parser in `src/services/statementParsers/` (deterministic ISIN/value anchors). Brokers: **UOB Kay Hian**, **FSMOne/iFAST**. `statementMatching.ts` (ISIN/currency must agree): ISIN → provider symbol → exact symbol → exact name; broker storage breaks ties. New broker: add parser + append to `routes/assets.ts` `parsers`; update error string + broker→`storageLocation` map; keep `statementMatching.test.ts` coverage. >50 holdings → 422 before FX/Yahoo lookups (one search per ISIN). Keep parser regexes linear (no lazy `.+?`/`[\s\S]*?` after a repeatable label; test equivalence + hostile input).

### Daily Unit-Trust NAVs

Unit trusts: `currentPriceNative`/`priceAsOf` (4 decimals) are authoritative, separate from check status; every NAV/FX valuation write is atomic; imports never seize automatic ownership. Details: [NAV runbook](docs/solutions/2026-09-10-daily-unit-trust-nav.md).

### CoinGecko Rate Limiting

Queue-based: 2.1s between calls, 30s in-memory cache, batch up to 50 coins.

### TTLCache

`TTLCache` uses `Map` insertion order for LRU eviction; eviction must check iterator's `done` flag, not key `undefined` (a legal `Map` key). Keep `TTLCache.test.ts` coverage for both cases.

### React Query + Zustand Split

- React Query: server state. No global `refetchInterval`; global `refetchOnWindowFocus` stays `false`. Money-sensitive `usePortfolio.ts` queries opt into `refetchOnWindowFocus` + `refetchOnReconnect`. First-load skeletons gate on `isPending`, not `isLoading` (a paused offline/hidden-tab load isn't fetching); never on `enabled: false` queries.
- Zustand: client state (currency + global monetary-privacy preferences)
- Shared preference cache: cancel pending reads before saving and merging success. Merge/roll back only changed fields. See [the runbook](docs/solutions/2026-11-06-shared-preference-cache.md).

### Structured Logging

All backend code uses `logger` (`src/lib/logger.ts`) — no `console.log` in prod. Respects `LOG_LEVEL` (debug/info/warn/error); invalid values fall back to `info`, so a typo can't suppress warn/error.

### Rate & Payload Limits

Global express-rate-limit on `/api`: 200 req/15 min, override `RATE_LIMIT_MAX` (local dev 10000); constants in `src/lib/constants.ts`. Express JSON cap **1mb** (`MAX_PAYLOAD_SIZE`), deliberately tight — if bulk import 413s, bump constant, don't widen globally.

Catalog caps: every asset-writing route MUST Zod-validate trimmed `name` ≤ `MAX_ASSET_NAME_LENGTH` (200), `symbol` ≤ 20 (manual/provider) or `MAX_ASSET_SYMBOL_LENGTH` (40: unit trust/CoinGecko/bulk); names feed regex. Shared + backend constants (`domain:check`).

Input safety ([runbook](docs/solutions/2026-12-14-security-audit-input-validation.md)): rendered links need `httpUrlSchema`, never `z.string().url()` alone (accepts `javascript:`); numeric fields need `.finite()` (JSON `1e999` = Infinity); encode + validate ids entering outbound URLs (`isCoinGeckoId`); routes that call providers or write data need `ensureUser` (`/prices/refresh`, `/prices/historical`).

### Pagination (Backend)

Trades/snapshots: optional `?page=1&limit=50`; no `page` → full array. Use `parsePagination()`/`paginatedResponse()` (`src/lib/pagination.ts`); preserve compatibility, clamp offset to Postgres's safe integer range. Numeric/date queries MUST use `parseBoundedIntegerQuery()`/`parseDateQuery()` (`src/lib/queryParams.ts`): reject partial/repeated/non-finite/fractional/impossible-calendar inputs; cap history/limit work before Prisma/providers.

### Atomic Investor Mutations

Investor create, stake update, owner reassignment + delete/reassign are multi-row changes — keep each in a `Serializable` Prisma transaction so a failed stake-history write can't clear owner or partially transfer/delete investor. Validate stake capacity before owner mutation.

### Trade Date & Analytics Contracts

Valid calendar dates, `exitDate >= entryDate`; UTC analytics months. `TradeAnalytics.profitFactor = null` → UI `∞` (wins/no losses); absent best/worst trades = null. USD `fundingCost` ≥ 0 (default 0): closed P&L = directional price P&L − funding; return = net ÷ entry size; analytics use net. Preserve funding in create/edit/import, clipboard, exports, demo and details. `TradePnLPreview.tsx`: inline net USD/return below funding; mirror `tradePnL.ts`, guard incomplete/non-finite results, respect privacy.

### Lazy-Loaded Routes

Pages: `React.lazy()` + `Suspense`. Vite `manualChunks`: socket.io-client, @sentry/react, @clerk/clerk-react. Let Vite split Recharts with the dashboard so the public entry does not preload it. `chunkRecovery.ts`: one reload/60s. Never cancel `vite:preloadError`: Vite would resolve undefined and crash React.lazy.

### Public Landing Page

Signed-out visitors use the local-data landing page. Follow the [landing page contract](docs/UI-CONTRACTS.md#public-landing-page) before changing its routing, bundles, content, or motion.

### Dev Demo Route

`src/dev/demoMode.tsx` — local-only `/dev/demo`, mocked API; never prod write APIs.

- `App.tsx` lazy-loads only under `import.meta.env.DEV`; never prod, no extra env gates.
- Mocks `/api/*` + `/api/v1/*`; unmount restores `fetch` + token getter; child routes await mocks (`DemoPages` `useLayoutEffect` + readiness timer), else React Query caches empties.
- Stateful CRUD/import resets on refresh; new mocked write/import routes → update `src/dev/__tests__/demoMode.test.ts`.
- Seed spans all buckets; sync `Position.assetId`/`asset` via `demoAsset(id)`, never array indexes; perf history: `days`/`from`/`to`/`all=true`.

### React Doctor Quality Scan

Advisory frontend audit (pinned command in Commands): triage input, not a refactor plan; doubt React 19 advice on React 18. `react-doctor.config.json` suppresses reviewed noise. Suppress new a11y/keyboard/ownership/render/data-integrity findings only with a noted FP reason. Known FPs (reviewed): `apiMockReady` in `demoMode.tsx`, `autoFocus` on Portfolio's inline perp input, `PerformersCard` index-suffixed key (same asset can appear twice — test-enforced).

### Ownership Checks on Mutations

Protected update/delete routes must filter by both `id` + `req.userId!`, never `id` alone (blocks cross-user mutation).

Global catalog rows are shared (`src/lib/authorization.ts`): `PUT`/`DELETE /assets/:id` need an `ADMIN_USER_IDS` admin; per-user flows (`POST /assets/:id/refresh-price`, `PATCH /assets/:id/nav`) 403 unless user holds asset; `GET /assets/:id` has only user's positions.

Tickers repeat across classes (USDE, BTC): reuse catalog rows by identity, then same-group symbol (`sameClassSymbolWhere`/`Key`, `lib/domain.ts`); add no `{ symbol }`-only lookups. Imports create rows via `importPriceFeed()` (no provider id = never priced); unpriced symbol matches adopt an identity only via `canAdoptIdentity()`; bare ticker = Yahoo id only if USD (`impliedYahooTicker`). Fix old rows: `scripts/repair-unpriced-equities.ts` (dry run first). UI keys by asset id, never ticker.

### Broker Credentials

`BrokerCredential` holds one read-only broker token per user and connector: AES-256-GCM, random IV, `userId`+connector as associated data, key `BROKER_TOKEN_KEY` (missing/malformed → feature off, server still starts). Only `services/brokers/credentialStore.ts` names the table; decrypt only in the connector call; never return or log a token (test-enforced). [Details](docs/plans/2026-12-01-read-only-broker-connectors.md#phase-2-step-2-what-was-built-and-decided). Tiger: device login, read scopes only, refresh token + account sealed together, needs `TIGER_OAUTH_CLIENT_ID` ([details](docs/plans/2026-12-01-read-only-broker-connectors.md#phase-3-step-2-what-was-built-and-decided)).

### WebSocket CORS

Socket.io origin validation uses exact matching (`origin === allowed`), same as Express CORS. Never prefix-match trusted origins.

### Optimistic Deletes

Delete mutations (`usePortfolio`/`useTrades`/`useSnapshots`) use optimistic updates, rollback on error.

### Async Feedback (Toasts + Status)

- sonner `AppToaster` (`components/layout/AppToaster.tsx`): raw `theme` (Sonner resolves `system` + tracks OS); Radix `DismissableLayerBranch` prevents toast clicks/focus closing any Radix layer. Keep its Radix pin: `docs/DEPENDENCIES.md`.
- Toaster `pointer-events-auto` counters modal pointer lock; `top-center` below `sm`, top offset 64px clears `h-14`. Modal FocusScope traps Tab: toasts unreachable by keyboard while a modal is open.
- `MutationCache.onError` toasts every failed mutation; handlers never fail silently (`console.error`-only catch = bug); copy/refresh/snapshot toast success + failure. Import `toast` from `@/lib/toast`: error toasts stay until dismissed (WCAG 2.2.1). Story: FORET.md.
- Skeletons announce via `DeferredStatus` (mounts empty); inline errors `role="alert"` + `aria-invalid`/`aria-describedby`.
- Retry: `QueryErrorNotice` (search: `SearchErrorNotice`). Keep loaded data on refresh failure. Empty states need a successful empty response.

### Responsive Mobile Design

Follow the [mobile contract](docs/UI-CONTRACTS.md#responsive-mobile-design) before changing tables, dialogs, touch targets, navigation, focus, or chart responsiveness.

### Smart Price Formatting

`formatPrice()` (`lib/utils.ts`): per-unit entry/exit/current prices, not `formatCurrency(..., 0)`; decimals <$0.01→5, <$0.10→4, <$10→3, <$1,000→2, ≥$1,000→0. Totals/sizes/P&L → `formatCurrency`; cost/total amounts → `currencyDecimals(currency)` (0 JPY/KRW, else 2), not magnitude-based `priceDecimals`. Portfolio Price/Avg Cost: app currency + differing `asset.nativeCurrency` on a muted second line via `localPriceLabel()` + `/fx/rates` USD→native map. Full-opacity `text-muted-foreground` (opacity variants fail contrast at 11px). Unit trusts: see Daily Unit-Trust NAVs.

### Smart Quantity Formatting

Use `useMoneyFormatter().formatQuantity()` for read-only quantity displays (tables, dialogs, history, previews) — masks when the eye is off, otherwise trims trailing zeroes and caps precision by asset type (equities 4, UT 3, crypto 8, cash 2). Keep editable fields as raw `FormattedNumberInput` strings so precision survives typing/saving.

### Formatted Amount Inputs

Use `FormattedNumberInput` for editable amounts — renders `10,000` over raw-string state; payloads stay safe. Avoid raw `type="number"` for finance amounts unless min/max needed. Never coerce leading-negative input positive (`sanitizeNumberInput('-1')` → `''`). Validate on submit with `isPositiveNumberInput()`/`isNonNegativeNumberInput()` (`src/lib/formValidation.ts`), not `required`/`parseFloat`, so the UI matches backend Zod. Never disable submit until valid: show field errors, focus the first.

### Trades Review Lenses

`Trades.tsx`: 3 lenses above shared Trade Tape: **Review** default (collapsed stats, All/Open/Closed table); **Ticker Dossier** (`?ticker=SOL`, `&asset=` if shared; chip clears); **Monthly Postmortem** (`?view=monthly`, month summaries, edge tags, loss review, open watchlist). `useTrades()` fetches all once; local filters preserve summaries across tab switches. Keep demo `TradeAnalytics.bestTrade/worstTrade` synced to seeds. `TradeForm` optional `trade` prop = edit; defaults entry 5 days ago, exit today. Tape rows clickable + keyboard-activatable (Clickable Rows). UI: `TradeLensViews.tsx`; aggregation: `tradeLensModels.ts`.

### News Tab

`/news` (`N`): owned (`custodyOf: null`) + open-trade holdings; holding page `?asset=<assetId>`. Details: [docs/NEWS.md](docs/NEWS.md). Binding rules:

- Bound `Asset.name` before any regex. Google News RSS (`.SI`) never fails the page: linear CDATA-safe parse, `news.google.com` links only; tier by `sourceUrl`, never enrich its redirects.
- Uncached failures reject; partial refresh keeps successes; all-Yahoo-failed rejects (React Query keeps last-good). `GET /news/asset/:assetId`: 404 unless an owned/open-trade news target.
- Tiers: unknown = tier 4/null label, never "verified"; tier 1/primary ONLY from official domains (gov/allowlist or `Asset.officialDomain`), never publisher strings. API: labels only, never scores/weights/position values/provider tags (test-enforced); flag feedback logs story metadata only.
- Enrichment (optional `ANTHROPIC_API_KEY`): Top stories only, from the FETCHED article body, pinned public-DNS fetches; success cache keyed by story id + sorted `affectedSymbols`; low confidence never served.
- X posts (optional `TWITTERAPI_IO_KEY` + `X_NEWS_SOURCES`): the roster is a secret; never name its accounts or quote their posts in this public repo.
- No money → no privacy wiring; demo mocks every news route.

### Portfolio Hero Summary

Follow the [portfolio hero contract](docs/UI-CONTRACTS.md#portfolio-hero-summary) before changing its desktop or mobile layout, metrics, or the Exposure formula.

### Perp Exposure Persistence

`User.perpExposureUsd Float?`: total open perp size in USD via `GET/PATCH /users/me/preferences`, shared by Portfolio + Dashboard across devices. `null` = never initialized, `0` = explicitly none. On load, a valid positive `foliobuddy-perp-exposure`/legacy `pa-portfolio-perp-exposure` seeds only a `null` server field (non-null wins) unless a manual save came first; clear local keys only after a PATCH succeeds. Edits gate on `hasLoaded`, not `isSuccess` ([controls](docs/UI-CONTRACTS.md#perp-exposure-controls)). Perps affect Exposure + Cash/Perps allocation, never net worth or snapshots. Demo mirrors the round-trip, resets to `null`.

### Portfolio Section Headers

Follow the [portfolio sections contract](docs/UI-CONTRACTS.md#portfolio-section-headers) before changing section levels, accent tokens, heading markup, or responsive variants.

### Custody Positions ("Held for Others")

`Position.custodyOf String?` — `null`=owned. Excluded from net worth, P&L, allocations, snapshots, exposure (backend filters `custodyOf: null`); Zod `z.string().nullable().optional()` (empty string → null). `Portfolio.tsx` splits owned vs custody (purple "Held for Others" card). `CustodyCheckbox.tsx` sits at bottom of every form, name dropdown (positions + `foliobuddy-custody-names` + "Add new person"); edit sends empty string to clear. Clipboard JSON has `custodyOf` when set.

### Creatable Storage Location Dropdowns

Follow the [location dropdown contract](docs/UI-CONTRACTS.md#creatable-storage-location-dropdowns) before changing which dropdowns take custom values, renames, saved options, Escape, empty values, or layering.

### Cash Positions (Stablecoins + Fiat)

`PositionForm` Cash Type = USDT/USDC/USDe/FDUSD/DAI or **Cash (fiat)**. Fiat USD/SGD/GBP uses manual `CASH` assets with validated FX (48h maximum). Preserve native units and recorded basis. Same-currency funding/proceeds use native amounts. Other transfers use current FX. Refresh quotes and current values atomically. Storage: stablecoins CEX/Onchain; fiat Broker account/Bank. Brokers: `FSMOne`, `IBKR`, `Tiger`, `UOB KH` (never `DBS`). Banks: `Citi`, `DBS`, `SCB`, `Trust+`, `UOB`. Check storage type on Type changes. [Cash FX](docs/solutions/2026-10-29-fiat-cash-fx.md).

### Equity Positions (Stock/ETF + Unit Trust)

Create-only sub-type toggle (edit infers category). Provider contract: **Stock/ETF** = `single`/`EQUITY`/`yahoo`; **Unit Trust** = `fund`/`UNIT_TRUST`/`manual`|`yahoo`|`fund-manager` (configured automatic NAV).

- **Form:** creatable broker, `storageType='BROKERAGE'`; cost currency = `asset.nativeCurrency` (SGD/JPY/TWD/KRW/NOK inputs, stored USD). Non-USD cost basis MUST await real `/fx/rates` (or SGD summary rate); fallback FX display-only. Edit USD→local via `costInitialized`.
- **Display:** default `groupBy='broker'`; header toggles `equityType`, persisted `foliobuddy-equity-group-by`. UT: `Unit Trust` badge + `NavStatus` (`priceAsOf` age, failed-check line); manual-priced non-UT non-cash: `priceAgeClass` age (muted <7d, amber 7–30d, red ≥30d/null).
- Summary identities use `lib/assetDisplayName.ts` + `ui/asset-label.tsx` across portfolio, dashboard, trades, snapshots and news. Company/fund labels stay concise; complete tickers/names wrap instead of truncating. Keep `Asset.name` intact for details, forms, matching and exports. Portfolio tables use content-sized columns and horizontal scrolling; native currency hints are nonbreaking (including four-decimal fund NAVs).
- **Upload:** dashed `<label>` wraps PDF input (click/drag-drop); matched UTs update, never duplicate: `statementMatching.ts` → `PUT /positions/:id` (parsed units/cost, `mode='reset'`) + parsed NAV via `PATCH /assets/:id/nav` (history/fallback; automatic NAV wins). No cash funding for matched statements (reconciliation).
- **Copy/Paste:** non-coingecko clipboard keeps `priceProvider`/`providerAssetId`/`nativeCurrency`/`exchange`/`isin`. Bulk import honors these only for new Assets (defaults `EQUITY→yahoo`, `UNIT_TRUST→manual`, else `coingecko`); existing assets match verified fund identity before symbol.

### Position Edit Modes

Native costs: `avgCostNative` primary; `avgCostUsd` ledger. [Repair](docs/solutions/2026-09-30-native-cost-reconciliation.md). IBKR [runbook](docs/solutions/2026-10-02-ibkr-merlin-background-sync.md): devices, permits, trade history, recovery. No agent-key writes. Sync cost = saved Flex statement cost while untraded since its close (`statementCosts.ts`, mirrored by Mac `audit.mjs`), else live average; each change notes a `PositionCostChange`.

`PositionForm.tsx`: `Edit Totals` (corrections) + `Add/Reduce Position` tabs.

- `Add`: extra quantity + required total/avg cost → weighted avg. `Reduce`: quantity + same pair as optional sale proceeds (`Total Proceeds`/`Avg Price`); basis removed at current avg; proceeds never alter avg/basis. Quantity 0 deletes unlinked positions; linked IBKR holdings retain history.
- Add New, Edit Totals, and Add/Reduce share the amount, asset, and cost fields. Follow the [position amount controls contract](docs/UI-CONTRACTS.md#position-amount-controls) for layout, privacy, exact balances, and editable percentage defaults.
- Optional `Fund From` (Add: debit pile, balance ≥ cost) / `Fund To` (Reduce: credit proceeds >0, empty piles allowed). Tab switch clears amounts + pile; direction-aware confirmation.
- Both tabs persist custody. `applyPositionDelta()` drives preview (qty/avg/total) and submit; never duplicate math. UI/math/submit: `PositionDeltaEditor.tsx`/`positionFormMath.ts`/`PositionForm.tsx`.

### Position Add/Reduce History

`PUT /positions/:id` + `positionDelta` writes `PositionHistory`; validate next quantity/basis against delta, update position + history in one `Serializable` transaction (pile read inside; P2034 → 409). `fundingCashPositionId` needs `positionDelta`, never custody rows (hide picker). Funded add ↔ cash `reduce`; reduce-only `positionDelta.proceedsUsd` → `PositionHistory.proceedsUsd` (>0 with pile) ↔ cash `add` (quantity = supplied native amount for matching fiat, else proceeds ÷ pile USD price, basis = proceeds). Shared `operationId`: cancel restores both. Proceeds ledger: `Sold for … · Realised …`. `Edit Totals`: `mode='reset'`, collapse old rows, never delete history. `DELETE .../history/:historyId`: only newest add/reduce, totals must match. Demo mirrors; story: FORET.md.

### Global Value Privacy

`AppShell` eye → `privacyStore`, persisted `foliobuddy-values-hidden`. All read-only account money and holding/trade quantities MUST use `useMoneyFormatter()` (`formatCurrency`/`formatPrice`/`formatSignedCurrency`/`formatQuantity`): pages, dialogs, tables, chart labels/tooltips, import and sync previews; inputs stay visible. Public current asset quotes and published NAVs use the unmasked `lib/utils.ts` formatters. Native sublabels: pass `valuesHidden` to `positionPriceDisplay.ts` for costs/totals, omit it for current quotes. Percentages, counts, chart geometry stay visible; copied charts reflect current privacy. See [privacy display contract](docs/solutions/2026-10-02-quantity-privacy.md).

### Dashboard Charts

Follow the [dashboard chart contract](docs/UI-CONTRACTS.md#dashboard-charts) before changing ranges, benchmarks, allocations, privacy, or image copy.

### Dashboard Investor Default

Dashboard investor filter defaults to primary owner (`isOwner = true`), not "all investors", when an owner record exists.

### Net Worth Card

Follow the [net worth contract](docs/UI-CONTRACTS.md#net-worth-card) before changing the metric rail, drawdown statistics, tooltips, or value animation.

### Performers Card

Borderless `divide-y` list, P&L-tinted title icons, muted tabular ranks. `getTopPerformers`/`getWorstPerformers` rank by absolute USD `unrealizedPnL`, not %.

### Motion

Follow the [motion contract](docs/UI-CONTRACTS.md#motion) before adding, removing or retiming an animation, transition or number ticker.

### Settings & Investors Page Layouts

Settings: flat, `<h2>` + `<Separator>`, no Cards. Investors: flat inline summary row (like History).

### Consistent Page Headers

All pages use same header pattern: `flex-col gap-3 sm:flex-row ... justify-between` wrapper, `text-2xl font-bold` title + muted subtitle, `size="sm"` buttons, `mr-1` icons. Every page sets `usePageTitle('...')`. High-scroll pages use `PageActionHeader` (sticks below shell at `top-14 sm:top-16`; `stickyOnMobile={false}` on Portfolio/News; hosts body panes — hero stats, lens tabs, counts). Dashboard intentionally scrolls normally.

### Destructive Actions in Headers

"Delete All" MUST live in the overflow `DropdownMenu` (⋮). Visible header buttons are non-destructive only (Copy All, Add/Log).

### Design System & Visual Identity

- **Colors**: indigo-tinted neutrals; `--primary` AA-safe as fill, not text. `index.css` fill→text: `.text-primary`→`--primary-text`, `.text-destructive`→`--loss-foreground`, `.text-warning`/`.text-info`→`-foreground` variants (+ `hover:`/`focus:` forms, no revert to fill). Never raw amber/green/blue for semantic text; fills `bg-warning`/`bg-info`; P&L `text-profit`/`text-loss`; chart colors only from `chartColors.ts`, never inline hex; dialog/nav scrims theme-invariant `bg-black/60|40`, never `bg-foreground/*` (dark-mode wash).
- **Theme**: `themeStore` `light`/`dark`/`system`; `resolveTheme()`+`useThemeEffect` track live OS changes; Clerk `baseTheme: dark` when resolved dark; `index.html` `theme-color` metas both schemes.
- **Fonts**: Plus Jakarta Sans (body) + JetBrains Mono (numbers); `.skeleton` shimmer everywhere; scrollbars thin 6px rounded thumb; empty states = icon + heading + description + CTA.
- **HelpTooltip**: `?` on finance terms; controlled open, tap-to-toggle, `stopPropagation` on pointer events (taps must not toggle `CollapsibleCard`). **Sidebar**: Linear-style active state (`border border-primary/30 bg-primary/10 text-primary font-semibold`, no stripe); desktop collapses to persisted 72px icon rail (`foliobuddy-sidebar-collapsed`), mobile full-width drawer.

## Environment Variables

All vars + comments: `packages/backend/.env.example` + `packages/frontend/.env.example`. Extra gotchas:

- Backend `PORT=4001`, never 3001 (reserved for other projects). `VITE_API_URL` needs full `/api/v1`.
- Empty `ADMIN_USER_IDS` warns at boot; catalog edit/delete then 403s for all users. `AGENT_API_KEY` authenticates agent calls; `AGENT_USER_ID` picks portfolio. After owner Clerk-ID rotation run `sync-backend-env.yml` to align `ADMIN_USER_IDS` + `AGENT_USER_ID`, else agent calls return HTTP 200 + empty portfolio.

### Testing Without Sign-In

No owner password, ever: [docs/TESTING.md](docs/TESTING.md). **Any change**: `npm run sandbox` (`preview_start` `sandbox`): real web+API+DB as `sandbox-user`, no auth header, `-- --reset` rebuilds, data `src/scripts/sandbox/fixtures.ts`. **Mocked UI**: Dev Demo Route. **Prod**: `prod-check.yml` after deploys/env syncs + daily: `gh run list -w prod-check.yml`, rerun `gh workflow run prod-check.yml`. Scale QA: `docs/qa/local-production-scale-runbook.md`; never prod data/builds.

## Deployment

- Backend Node: `https://api.foliobuddy.xyz`; static frontend: `https://foliobuddy.xyz` (rewrites API calls); Postgres private network. Backend auto-deploy: GitHub Actions, main pushes touching backend; frontend: Vercel. DB backups daily/weekly/monthly → private object storage.
- `DEPLOYMENT.md`: public shape, checks, monitoring, smoke tests, backups; secrets in private ops notes. API-path changes: backend before frontend. Env-var workflow: `printf`, never `echo`.
- Clerk: only Development `pk_test_`/`sk_test_` keys work on localhost; `User.id` IS the Clerk id, so users never transfer instances. Keys, secret sync (`sync-backend-env.yml`) + switching runbook: DEPLOYMENT.md "Auth (Clerk)" + `docs/solutions/2026-08-17-clerk-dev-to-prod-user-id-remap.md`.

### Copy/Paste JSON Import Pattern

Portfolio/Trades/History share 1 pattern: per-row clipboard icon, Copy All header button, Import tab in Add/Log dialog — 1 JSON format for copy + import. Bulk row errors: `userSafeErrorMessage()`, never raw Prisma text.

Position imports reuse one UUID `requestId` for unchanged retries. Check `bulkImportIdempotency` first.
Save payload/ID in tab session storage, scoped to API, owner and sign-in session, before dispatch.
Clear on acknowledgement or logout. Partial corrections retain a sealed original receipt.
Row deletion removes the backend receipt.
See [the import retry runbook](docs/solutions/2026-10-29-position-import-retries.md).

### Branding

- **FolioBuddy**, flat Embrace master `packages/frontend/public/logo.svg`; app identity uses `components/layout/BrandMark.tsx`, never recreate retired growth-chart mark.
- `apple-touch-icon.png` + `public/icons/` raster exports MUST stay synced to SVG; `manifest.webmanifest` install metadata; `index.html` links 180px Apple touch icon (favicon doesn't control iOS icon).
- Packages `@foliobuddy/*`, root `foliobuddy`; repo `n3moxyz/foliobuddy`; local DB `example_portfolio_db`; prod storage/buckets in private ops notes.

### Clickable Rows (Keyboard Safety)

Automatic snapshot and position rows support pointer clicks. Snapshot expansion uses a named button with `aria-expanded`. Keep table rows as rows. Every keyboard-activatable row MUST guard `onKeyDown` with `e.currentTarget === e.target`; actions `TableCell` must stop BOTH `onClick`/`onKeyDown` propagation, else nested Enter/Space fires row action (WCAG 2.1.1). Apply to non-table rows too. References: `TradeTable`, `PositionRow`, `SnapshotTable`, `PositionTable` mobile cards.

## Design Context

`PRODUCT.md` is the source of truth for users, brand, aesthetic and design principles. Dark mode primary; Linear/Raycast polish × Dune data-density. Tools asking for `.impeccable.md` use `PRODUCT.md`.

## Gotchas & Notes

- Wrong ports/"DB Down": check `.env.local` first; it overrides Vite `.env`.
- Prisma relations use `onDelete: Cascade`. Snapshots need a unique constraint + check-before-create.
- Position P&L displays as %; bulk import `skipPriceFetch: true`, scheduler fetches in 1 min.
- Push/PR CI: typecheck, standalone backend Docker build, tests, NAV Postgres verify, frontend build, `npm run format:check`. Follow the publication authorization above. Enable Claude CI auto-fix when available (`ccd_pr` `set_monitor`, `auto_fix` + `address_comments`). Otherwise monitor CI and address findings directly.
- npm 10.8.2/`uuid` override/ExcelJS rules: `docs/DEPENDENCIES.md`.
- Sentry: unexpected 500s only, skip Zod 400s + AppErrors <500. Node `console.error` crashes on ZodError: integration tests MUST mock logger.
- vitest `exclude: ['dist/**']` prevents duplicate runs after `npm run build`.
- `@foliobuddy/shared` imports MUST be declared in consumer `package.json`: hoisting masks omissions, Vercel `npm ci` rejects them; CI `npm ls --workspaces` guards.
- Backend Dockerfile package-isolated: `src/lib/constants.ts`/`domain.ts` duplicate shared enums/helpers; `npm run domain:check` enforces parity.
- Backend Docker stages pin npm 11.19.1 to avoid npm 10's dependency resolver crash. Root lockfile stays on npm 10.8.2.
- Prod WebSocket needs `VITE_WS_BACKEND_URL`: `DEPLOYMENT.md`.

### Reverse proxy trust

When changing ingress, set `TRUSTED_PROXY_CIDRS` only to verified proxy networks. Preserve direct-route spoof protection. Check client IPs and rate limits through the actual deployed route before DNS cutover.
