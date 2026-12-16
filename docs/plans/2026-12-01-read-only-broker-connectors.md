# Read-only broker connectors (IBKR Flex, Tiger OAuth2)

Status: in progress. Phase 1, Phase 2 steps 1 and 2 (with the Settings form) and Phase 3 steps 1 to 3 are built. Phase 2 step 3 is built and collecting its 3 daily comparisons. Its first comparison led to statement costs (built 2026-12-03). Decisions A and B are decided.

## The rule

Every broker connection MUST use a credential that **the broker itself** limits to reading.
Our own code is never the only thing that stops a trade.

| Connection                                             | Broker-enforced read-only?                     | Allowed                      |
| ------------------------------------------------------ | ---------------------------------------------- | ---------------------------- |
| IBKR Flex Web Service token                            | Yes. The token reaches only the report service | Yes                          |
| Tiger OAuth2 with only `account query` + `trade query` | Yes. Trade permission is never granted         | Yes, if Phase 0 confirms it  |
| Statement file upload (PDF/CSV)                        | Yes. No credential exists                      | Yes                          |
| Current Codex IBKR connector                           | Yes, per the existing runbook                  | Yes, as a manual backup only |
| Tiger signature key (Tiger ID + RSA key)               | No. It inherits full trading permission        | **No**                       |
| moomoo OpenD, any password-sharing aggregator          | No                                             | **No**                       |

Third-party aggregators (SnapTrade, Plaid) are out of scope for now. In December 2026, neither covered Tiger or Singapore.

## How the IBKR plan differs from today

|                                        | Today: Codex connector + Mac helper/worker                                                                        | Proposed: IBKR Flex Web Service                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Who reads IBKR                         | Codex's IBKR plugin, on your Mac                                                                                  | The FolioBuddy backend (or the Mac worker, see Decision A)           |
| What must be running                   | Merlin awake, Codex signed in, IBKR plugin connected                                                              | Nothing on your side (server option)                                 |
| Credential                             | Codex/IBKR sign-in on the Mac. Reconnect when it expires                                                          | One Flex token per user, 6 hours to 1 year, IP-restricted            |
| Broker data on the server              | None                                                                                                              | One encrypted token per user (server option)                         |
| Freshness                              | Live, at capture time                                                                                             | Positions and cash as of the last report, usually the previous close |
| Asset classes                          | Stocks only (`asset_class: 'STK'`)                                                                                | All open positions in the query. Phase 2 still accepts stocks only   |
| Trade history                          | 90 days, with a month-to-date fallback after `INVALID_ARGUMENT`                                                   | Up to 365 days per query. No fallback needed                         |
| Pairing machinery                      | Helper pairing, device keys, permits, sync requests (~4,000 lines in `scripts/ibkr-sync-*` plus backend services) | Not needed for the server option                                     |
| Review, reconcile, checkpoint, restore | `ibkrSyncService.ts`                                                                                              | Same pipeline, fed by a common snapshot                              |

Prices change less than you might expect: the scheduler already reprices equities from Yahoo every minute. The sync matters mostly for quantities, cost basis, cash and trades.

## Owner decisions

**Decision A: where the Flex token lives. Decided: the server (owner, 2026-12-02).**

The owner confirmed the server option, the `BrokerCredential` table and the `BROKER_TOKEN_KEY` secret on 2026-12-02. Phase 2 step 2 built them. The options as weighed:

- _Server:_ the backend polls Flex on a schedule. No Mac dependency. Needs a new secret, `BROKER_TOKEN_KEY`, for AES-256-GCM encryption at rest. The IP allowlist is optional and off by default (see the IP lock decision under Multi-user credential security).
- _Mac worker:_ keeps today's property that no broker credential is on the server. Keeps the Merlin dependency.
- Why the server is safer, not only easier:
  - A user who opts in to the IP allowlist makes a stolen token useless away from the backend. Merlin's home IP can change, so a Mac token is hard to IP-lock.
  - Using the token needs code execution on the backend. That attacker can already read the same positions, cash and trades in the database. The token adds little new exposure.
  - Merlin runs Codex, agents and browsing, so it has a wider attack surface than a single-purpose backend.
  - Every FolioBuddy user can connect without running a Mac. Tiger OAuth2 tokens use the same store, so there is one standard.
- Strongest counterargument: the server holds every connected user's token, while a Mac holds only one. The current design deliberately kept broker access off the server. This is a foundations change, so the owner reads the credential-storage diff line by line.
- Worst case for either option: someone reads account data. No option allows a trade.

**Decision B: the Codex path. Decided: Flex runs everything, and the Codex code stays as a manual backup.**

- After Phase 2 verification, Flex serves the daily schedule and the **Sync IBKR** button (desktop and phone).
- Turn off Merlin's daily worker schedule, so two paths never write the same rows. Keep the helper, worker and pairing code installed.
- The backup runs only by hand, for example when Flex is down: `node scripts/ibkr-sync-worker/worker.mjs "$PWD" --once`.
- Keep the Codex path's tests in CI so the backup does not rot. Its Codex and IBKR sign-in can expire while unused, so the owner may need to reconnect before using it.
- Decision C (below) removes the **Sync IBKR** button. Flex serves the daily schedule only.

**Decision C: no sync buttons. FolioBuddy syncs every day by itself. Decided (owner, 2026-12-15).**

- Remove the **Sync IBKR** and **Sync Tiger** buttons. The owner connects IBKR Flex and Tiger once in Settings.
- FolioBuddy then reads each connected broker once a day, at a default hour the app picks. The owner can change the hour in Settings.
- A run saves only routine changes. Anything else saves nothing and waits for the owner's review on that broker group. That review is the only place a review appears.
- This request replaces the Phase 2 step 3 gate of 3 clean comparisons. That gate could not pass: the comparison job queued only users with a recent Mac sync, and no Mac sync has run since 2026-12-01. The one production difference (2026-12-01) was the statement-cost case, which `statementCosts.ts` already handles.
- What was built, and what is not verified: [Daily automatic sync](#daily-automatic-sync-built-2026-12-16).

## Common contract

Built in Phase 1: `packages/backend/src/services/brokers/snapshot.ts` (Zod schema, the source of truth). In short:

```ts
interface BrokerSnapshot {
  version: 1;
  source: 'ibkr-codex' | 'ibkr-flex' | 'tiger-oauth' | 'statement';
  storageLocation: 'IBKR' | 'Tiger';
  readStartedAt: string; // when reading started; a newer saved sync makes the snapshot stale
  asOf: string; // when the broker's data is valid (a daily report's close)
  holdings: Array<{
    instrumentId: number; // broker contract id (IBKR conid), Int32
    yahooSymbol: string; // matches a FolioBuddy asset's provider id, e.g. 7203.T
    currency: string;
    quantity: number; // > 0; connectors leave out closed rows
    avgCostNative: number;
    assetClass: 'STK';
  }>;
  cash: {
    baseCurrency: string;
    baseCash: number;
    baseToUsd: number;
    netCashUsd: number;
    balances: Array<{ currency: string; cashBalance: number; fxRateToUsd: number }>;
  };
  executions: Array<{ id; symbol; currency; side: 'BUY' | 'SELL'; quantity; date }>;
  executionsFrom?: string; // start of complete coverage
}
```

`parseBrokerSnapshot()` is the boundary for every connector. It answers a generic 422 that never echoes broker data. A `BrokerConnector` interface (`fetchSnapshot(credential)`) arrives in Phase 2 with the first connector that fetches. The Codex path pushes captures instead. A test fails if any file under `services/brokers/` mentions an order, transfer or trade-write call.

## Phases

### Phase 0: spikes (no production change)

1. Create one Activity Flex Query (Open Positions, Cash Report, Trades) and a token with an IP restriction. → verify: a local script fetches the XML. Record which fields map to `BrokerSnapshot` and the report's as-of time.
2. Check whether a Trade Confirmation Flex Query adds same-day trades. → verify: a trade made today appears in it.
3. Confirm the backend's outbound IP is static. → verify: two checks a day apart return the same address. Keep the address in private ops notes, never in this public repo. Needed only for users who opt in to the IP lock.
4. Check Tiger OAuth2 for a Tiger Singapore (TBSG) account: is it available, is it a redirect flow a web app can use, what are the scope names, and does it really expire after 15 days? → verify: the consent screen shows only query scopes. Never try an order on a live account.
5. If Tiger OAuth2 is not available for TBSG, use Tiger statement import for Phase 3 instead.

Spike scripts: `scripts/broker-spikes/ibkr-flex-inspect.mjs` and `scripts/broker-spikes/tiger-oauth-inspect.mjs`. They keep credentials and raw data in `~/.foliobuddy/broker-spikes/` (mode 0600), outside this public repo. They print structure (names, counts, date ranges), never amounts, account ids or tokens.

#### Phase 0 findings (2026-12-01)

**IBKR Flex Web Service** (from IBKR's Flex docs):

- `GET https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest?t={token}&q={queryId}&v=3` returns `<Status>Success</Status>` and a `<ReferenceCode>`. Ignore the returned `<Url>`.
- `GET .../GetStatement?t={token}&q={referenceCode}&v=3` returns the report. Large reports need a wait before it is ready.
- Optional range: `p` (number of days) or `fd` + `td` (`YYYYMMDD`). Without them, the query's own Client Portal period applies.
- Limits: 1 request per second and 10 per minute per token (error 1018). Too many failures give error 1025.
- Errors the connector must handle: 1012 token expired, 1013 IP restriction, 1015 token invalid, 1019 generation in progress (retry), and 1001/1004–1009/1021 (retry later).
- Token: valid for 6 hours to 1 year. An IP allowlist is set when the token is generated. One token covers every query on the account.
- **Tested 2026-12-01 on the owner's account: the Flex report works.**
  - Query "FolioBuddy read-only sync" (Activity Flex, XML, Last 365 Calendar Days). Sections: Account Information (only Account ID and Currency, so no name or address), Cash Report (Base Currency Summary + Currency Breakout), Open Positions (Summary), Trades (Execution) and Currency Rates.
  - **As-of time:** a report generated on 1 December at 11:20 EST covered up to `toDate` 30 November. `OpenPosition.reportDate` was 30 November. So Flex data is the previous day's close, as expected.
  - Report contents: base currency USD. Cash for 5 currencies plus a base summary. One open stock position. 163 executions (108 `STK`, 55 `CASH` for FX conversions). 12,207 conversion-rate rows. That last section is most of the report's size, so in Phase 2 keep only the rows for the snapshot date.
  - Same-day trades are untested. Add a Trade Confirmation Flex Query later only if a daily-close sync proves too stale.
- Field map to today's `IbkrCapture` (Phase 1 adapter):

  | `IbkrCapture`                                                    | Flex                                                                                                                                        |
  | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
  | `holding.contract_id`                                            | `OpenPosition.conid`                                                                                                                        |
  | `holding.contract_description` (`SYM @EXCH`)                     | `OpenPosition.symbol` + `listingExchange`                                                                                                   |
  | `holding.position`                                               | `OpenPosition.position`                                                                                                                     |
  | `holding.average_price`                                          | `OpenPosition.costBasisPrice`                                                                                                               |
  | `holding.market_price` / `market_value`                          | `OpenPosition.markPrice` / `positionValue`                                                                                                  |
  | `holding.currency` / `asset_class`                               | `OpenPosition.currency` / `assetCategory`                                                                                                   |
  | `balance.currency` / `cash_balance`                              | `CashReportCurrency.currency` / `endingCash` (rows with `levelOfDetail="Currency"`)                                                         |
  | `balance.exchange_rate`                                          | `ConversionRate.rate` for the report date, currency → base                                                                                  |
  | `summary.total_cash_value`                                       | `CashReportCurrency.endingCash` on the `BASE_SUMMARY` row                                                                                   |
  | `summary.gross_position_value`, `net_liquidation`                | Not in this query. Add the "Net Asset Value (NAV) in Base" section in Phase 2                                                               |
  | `execution.id`, `symbol`, `currency`, `side`, `quantity`, `date` | `Trade.tradeID` (or `ibExecID`), `symbol`, `currency`, `buySell`, `quantity`, `dateTime`. Skip `assetCategory="CASH"` rows (FX conversions) |
  | `executionsFrom`                                                 | `FlexStatement.fromDate` (365 days, so no month-to-date fallback)                                                                           |

- How the spike token was handled: enabling the service created an 11-month token with no IP lock. A new 6-hour token replaced it, which cancelled the first one. The token went from the page to `credentials.env` through a one-time RSA key, so it never appeared in a transcript. Production tokens come from each user in Settings (see Multi-user credential security).

**Backend outbound IP** (step 3): not needed. The production token has no IP restriction, and its first check from the production server passed on 2 December 2026. If an IP restriction is ever added and the IP changes, Flex returns error 1013, and the connector shows it as "IP changed", not as a generic failure.

**Tiger OAuth2** (from Tiger's public discovery document and the Python SDK source):

- Discovery: `https://openapi-oauth2.tigerfintech.com/.well-known/oauth-authorization-server`.
- Scopes: `api.basic:read`, `api.quote:read`, `api.news:read`, `api.account:read`, `api.trade:read`, `api.trade:write`. Read-only means requesting only `api.basic:read api.account:read api.trade:read`.
- **Do not use the SDK's login.** The official SDK requests every scope the server supports, including `api.trade:write`. Our client requests only the read scopes, and it refuses and revokes any token that carries `api.trade:write`.
- Flows: authorization code with PKCE (S256), **device code** and refresh tokens. Clients register themselves as public clients (RFC 7591, no secret). The device flow lets the backend run the login without a redirect URI: Settings shows a code, and the owner approves on Tiger's site.
- API calls: `POST https://openapi.tigerfintech.com/gateway` with `Authorization: Bearer <token>`. The body has `method`, `version`, `charset`, `timestamp` and `biz_content` (a JSON string), with no `tiger_id` or signature. Read methods include `accounts`, `positions`, `assets`, `prime_assets`, `orders` and `order_transactions`. The Node SDK is not needed.
- Tiger's docs say OAuth2 is for individual users only. Institutional accounts must use signature keys, which are not allowed here.
- **Tested 2026-12-02 on the owner's TBSG account: read-only OAuth2 works.**
  - Consent screen: it names the client and lets the owner pick live accounts. It lists only Basic data, Account information and Trading queries. No trading permission was offered.
  - The consent link first sent the owner to the developer dashboard after sign-in, which lost the code. A second code, opened while already signed in, reached the consent screen. Settings must tell the owner to sign in to Tiger first, then open the link.
  - Granted: `api.trade:read api.basic:read api.account:read`. Access token: 1 hour (JWT with claims `accounts`, `scope`, `sub`, `tenant_id` and others). A refresh token is issued, and refreshing keeps the same scopes.
  - Gateway `version` `2.0` works. These calls returned `code 0`: `accounts` (3 accounts, fields `account`, `accountType`, `capability`, `status`), `positions`, `assets`, `prime_assets` and `filled_orders` (90 days of order history).
  - `positions` fields include `contractId`, `symbol`, `market`, `currency`, `position`, `averageCost`, `latestPrice`, `marketValue`, `secType` and `updateTimestamp`. `filled_orders` fields include `id`, `orderId`, `symbol`, `action`, `filledQuantity`, `avgFillPrice`, `commission`, `currency` and `updateTime`.
- Still open: the refresh token's real lifetime (docs say 15 days). Run `node scripts/broker-spikes/tiger-oauth-inspect.mjs refresh` on or after 2026-12-17 to find out. The read-only token stays in the private directory until then. Revoke it with the script's `revoke` command or on the dashboard under Authorized Applications.
- Not allowed: the signature RSA key on the developer dashboard. It has full trading permission. The owner regenerated it on 2026-12-02 after it appeared in a session transcript, and nothing uses it.

### Phase 1: common snapshot, no behavior change

**Done 2026-12-02.**

1. ✅ `BrokerSnapshot` and its Zod schema (`services/brokers/snapshot.ts`). → `brokerSnapshot.test.ts`: a valid snapshot plus 30 hostile cases (non-finite numbers, Int32 overflow, markup in tickers, duplicates, coverage gaps, oversized arrays) all get the same generic 422.
2. ✅ Adapter `ibkrCaptureSnapshot()` (`services/brokers/ibkrCodex.ts`). `reconcileIbkrInTransaction` and `syncPatches` now read only the snapshot. → Nothing tested `reconcileIbkrInTransaction` directly, so `ibkrReconcile.test.ts` first pinned golden digests of today's output (preview, apply + replay, link by ticker, close by executions) in its own commit. The refactor kept all four digests identical. The full backend suite passes (887 tests).
3. ⏸ Scoped down: `rowsFor` stays hard-coded to `'IBKR'`. Making it a parameter now would be speculative, because the Tiger connector also needs its own contract-id and cash columns (a migration). `ibkrReconcile.test.ts` already proves an IBKR run never reads or writes Tiger, custody or other users' rows. Phase 3 parameterizes the location with its migration and adds the reverse test.
4. Accepted differences, both refusals only: the repeated capture validation now runs just before the "newer sync" guard instead of just after, and a zero FX rate is now rejected (422) instead of accepted as finite.

### Phase 2: IBKR Flex connector

1. ✅ **Done 2026-12-02.** `brokers/ibkrFlex.ts`: `SendRequest` → poll `GetStatement` → parse XML → `BrokerSnapshot`. Respect IBKR's Flex rate limits. Fail closed on unknown sections or non-stock positions (send them to review, as today). → `ibkrFlex.test.ts`, `ibkrFlexReport.test.ts` and `flexXml.test.ts`. The fixtures are synthetic (`__tests__/helpers/ibkrFlex.ts`). They copy the Phase 0 report's structure (element and attribute names, levels, formats), never its values. Details below.
2. ✅ **Done 2026-12-02.** Credential storage: a `BrokerCredential` table (one row per user and connector), AES-256-GCM encryption, and owner-only routes to save, read status, test and disconnect. → `credentialCrypto.test.ts`, `credentialStore.test.ts`, `routes/brokers.test.ts`, `flexJobQueue.test.ts`, `brokerCredentials.test.ts`, and `scripts/verify-broker-credentials.ts` against real Postgres in CI. Details below.
3. **Built 2026-12-02. Gate replaced by Decision C (2026-12-15).** Verification: preview Flex snapshots without applying them, and diff each one against the latest Codex run. → verify: at least 3 daily diffs show no unexplained difference. Settings → IBKR Flex Connection → **Flex vs Codex Check** says when it passes. Details below.
4. **Built 2026-12-16, not verified in production.** Switch over: Flex applies through the same review, checkpoint and verify steps. The daily automatic sync uses Flex, and Decision C removed **Sync IBKR**. → verify: one scheduled run reaches `synced`, and one review from the IBKR group saves "Saved and verified". Details: [Daily automatic sync](#daily-automatic-sync-built-2026-12-16).

#### Phase 2 step 1: what was built and decided

Files under `packages/backend/src/services/brokers/`:

| File                | Job                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `ibkrFlex.ts`       | Fetch, retries, per-token rate limit, error mapping. Exports `ibkrFlexConnector`          |
| `ibkrFlexReport.ts` | Activity Flex report → `BrokerSnapshot`, with every fail-closed check                     |
| `flexXml.ts`        | Linear-time XML reader: no DOCTYPE, no unknown entities, limits on size, depth and counts |
| `flexTime.ts`       | Flex dates and times (US/Eastern) → UTC instants                                          |

`snapshot.ts` gained the `BrokerConnector` interface (`source`, `fetchSnapshot(credential)`). `ibkrCapture.ts` now exports its venue table as `ibkrVenue()`, so both IBKR paths map exchanges the same way.

**Times.** Flex writes dates as `yyyyMMdd` and times as `yyyyMMdd;HHmmss`, in US/Eastern.

- `asOf` = 23:59:59 US/Eastern on the statement's `toDate`. The report holds that day's close, and every trade in it is at or before that instant.
- `readStartedAt` = `asOf`, not the fetch time. The data describes the close, so a sync saved after the close is newer than the report, and reconciliation refuses the report as stale. The schema also needs `readStartedAt` ≤ `asOf`.
- `executionsFrom` = 00:00:00 US/Eastern on `fromDate`.
- Trade `dateTime` values convert with the offset in force on that day. A time in the skipped spring-forward hour is refused. A time in the repeated fall-back hour takes the earlier (EDT) instant.
- Known edge: an Asian trade on the next local day happens before midnight US/Eastern, but the report for `toDate` does not include it. If a Codex backup run saves in that window, the report passes the stale check and writes the older quantity until the next day's report. Step 4 must keep the two paths from running on the same evening.

**Query shape.** The connector refuses (422, with a message that says what to change) a report that:

- covers more than one account, or is not an Activity Flex (`type="AF"`) report.
- lacks one of the five sections (Account Information, Cash Report, Open Positions, Trades, Currency Rates), repeats one, or adds any other section. An empty section (`<Trades />`) is fine.
- has Open Positions below Summary level, or Trades rows other than `<Trade levelOfDetail="EXECUTION">`.
- uses another date or time format.
- is older than 7 days, was generated before its last day closed, or was generated in the future.

**Holdings.** Only `STK` with multiplier 1. Any other asset class, a short position, or a row not dated on `toDate` gets a 422. `positionValue` must equal `position` × `markPrice` (the Codex allowance). Zero rows are left out. Flex writes some tickers with a Yahoo-style suffix (for example `7203.T`) and some without. Both forms map to one Yahoo symbol. An unsupported exchange gets the same 409 as the Codex path.

**Executions.** Only `STK` rows, with `tradeID` as the id. The symbol loses its venue suffix, because reconciliation matches the bare broker code. `CASH` rows (FX conversions) and other non-stock trades are skipped: they cannot change a stock holding, and reconciliation uses executions only as evidence to close one. A cancellation (`BUY (Ca.)`), a quantity sign that disagrees with `buySell`, or a trade after `asOf` gets a 422.

**Cash.** Only `ConversionRate` rows for `toDate` are read, and each must convert to the base currency. Every currency row needs a rate. Currency cash × rate must tally with the `BASE_SUMMARY` row within 0.1 base units plus 0.01% of gross foreign cash. The Codex check allows 1% because its values refresh at different moments. Flex values come from one end-of-day run, and the Phase 0 report tallied to 1e-13, so the Flex allowance is tighter.

**Fetch.**

- Rate limit per token: one request per 1.1 s and 10 per 61 s (IBKR's limits plus a margin). The limiter keys tokens by SHA-256 digest and runs one token's requests in order.
- `SendRequest`: up to 3 attempts. `GetStatement`: up to 6 polls, 2 to 20 s apart. One fetch needs at most 9 requests but can take about 75 s, so run it in a background job, not inside an HTTP request.
- Retried codes: 1001, 1004–1009, 1018, 1019 and 1021.
- Distinct errors (`IbkrFlexError.reason`): 1012 `token-expired`, 1013 `ip-changed`, 1015 `token-invalid` (all 409). 1010/1014 `query-invalid` (409). 1018/1025 `rate-limited` (429). Retries used up `unavailable` (503). Anything unknown `rejected` (502).
- Redirects are refused. Replies are capped at 20 MB and must be valid UTF-8.

**Token secrecy.** Every error is fixed text with no `cause`. Only one function builds the URL. The credential is shape-checked before any request. `ibkrFlex.test.ts` plants the token in fetch errors, HTTP error pages and Flex error replies, then checks the message, stack, `inspect` output and every logger call. A deliberately reintroduced leak made those tests fail. Sentry's fetch instrumentation would also record the URL in breadcrumbs and spans, so `lib/sentry.ts` excludes every `interactivebrokers.com` host from it (`sentry.test.ts`).

**Open for later steps.**

- ✅ Step 2 stores the account's last 4 characters and refuses a report from another account.
- No securities tally yet. The Codex path checks holdings × rate against the account summary. The current query has no NAV section. Add "Net Asset Value (NAV) in Base" and a tally once a real report confirms its field names.
- The report must name one account (the `accountId` on `FlexStatement` and `AccountInformation` must agree), but the snapshot carries no account id. Step 2 should store the Flex `accountId` (last 4 characters) and refuse a report from another account.
- For a non-USD base account, `baseToUsd` comes from one `ConversionRate` row. The cash tally checks that rate only when the account holds USD cash. The Codex path has the same gap. A cross-check against FolioBuddy's own FX rates could close it.
- The rate limiter is per process. Step 2's scheduler should run one Flex fetch at a time, which also caps memory (a 20 MB report can need a few hundred MB while parsed). The **Sync IBKR** route needs its own per-user limit. Step 2 added that queue (`flexJobQueue`). Steps 3 and 4 reuse it.

#### Phase 2 step 2: what was built and decided

Decision A is decided: the Flex token lives on the server. The owner approved the table and the secret on 2026-12-02.

**Table.** `BrokerCredential`, primary key `(userId, connector)`, cascade on user delete. Migration `20261202120000_broker_credentials` adds this one table. No existing table or column changes. Prisma also needs the back-relation field `User.brokerCredentials`, which changes no SQL.

| Column           | Holds                                                                            |
| ---------------- | -------------------------------------------------------------------------------- |
| `connector`      | `ibkr-flex` or `tiger-oauth` (Phase 3 step 2)                                    |
| `ciphertext`     | `BYTEA`: the encrypted token followed by the 16-byte GCM tag                     |
| `iv`             | `BYTEA`: 12 random bytes, new on every save                                      |
| `keyVersion`     | which key encrypted the row (now `1`)                                            |
| `queryId`        | the Flex query ID. Not secret, and useless without the token. Nullable for Tiger |
| `expiresAt`      | the expiry date the user reads in IBKR                                           |
| `tokenLast4`     | shown in Settings                                                                |
| `accountIdLast4` | set by the first successful fetch                                                |
| `lastResult`     | `ok` or a fixed failure code, never broker text                                  |
| `lastResultAt`   | when that result was recorded                                                    |

**Encryption** (`services/brokers/credentialCrypto.ts`).

- AES-256-GCM with a random 12-byte IV per value.
- Associated data: `["foliobuddy/broker-credential", keyVersion, userId, connector]` as JSON. A ciphertext copied to another user's row or another connector fails to decrypt. So does a row labelled with another key version.
- Key: `BROKER_TOKEN_KEY`, 32 random bytes in canonical base64. Zod checks it at boot. A missing, short, long, hex, base64url, non-canonical or repeated-byte key turns broker connections off with a warning. The server always starts. The status route then answers `available: false`, the other routes answer 503, and no route touches the table.
- Rotation: the version is a constant (`1`) for now, so no second setting exists. To rotate, add the new key as version 2, re-encrypt each row (open with the old key, seal with the new one), then remove the old key. Until a row is re-encrypted it fails closed, and its owner saves the token again.
- The secret was created with `openssl rand -base64 32 | gh secret set BROKER_TOKEN_KEY`, so it never appeared in a terminal or transcript. `sync-backend-env.yml` copies it to Coolify.

**Store** (`services/brokers/credentialStore.ts`). It is the only module that names the table, and the only caller of `openBrokerSecret`. `brokerCredentials.test.ts` enforces both by scanning the source.

- Every query is keyed by the caller's user id.
- Status reads select status columns only, never `ciphertext` or `iv`.
- Decryption happens in one place: the argument of the `ibkrFlexConnector.fetchSnapshot` call. The plaintext exists only for that call.
- Saving again replaces the token, clears the last result and keeps `accountIdLast4`. A new token must still read the same account. To connect another account, the user disconnects first.
- Each result is written with `WHERE iv = <the IV the fetch used>`. The IV changes on every save, so a token saved again or disconnected during a fetch wins, and the stale result is dropped.
- The account binding uses a compare-and-set: the first successful fetch stores the account's last 4 characters only while the column is empty. Any later report from another account records `account-changed` and returns no snapshot. A report with no account records `rejected`.
- Known limit: the binding compares 4 characters. Two accounts of one user that share their last 4 characters would pass. The approved shape stores only the last 4.

**Snapshot.** `BrokerSnapshot` gained an optional `accountRef` (exactly 4 letters or digits). The Flex report sets it to the account id's last 4 characters. The Codex path leaves it out. Nothing else changed in the contract.

**Routes** (`routes/brokers.ts`, mounted at `/api/v1/brokers` behind Clerk `ensureUser` only):

| Route                  | Does                                                                          |
| ---------------------- | ----------------------------------------------------------------------------- |
| `GET /ibkr-flex`       | Status: connected, token last 4, account last 4, expiry, last result, testing |
| `PUT /ibkr-flex`       | Save `{ token, queryId, expiresOn }`. Write-only: answers status              |
| `DELETE /ibkr-flex`    | Disconnect: deletes the row (204)                                             |
| `POST /ibkr-flex/test` | Queues one Flex fetch that checks the token and binds the account (202)       |

- Save reuses the connector's token and query-ID shape checks. The expiry must be a real `YYYY-MM-DD` date from today to 366 days ahead. Extra fields are refused. Each error names the field, never its value.
- Request bodies can hold a token, and body-parser errors quote the body. So the router answers every error itself with fixed text, and `brokersErrorHandler` catches parser errors before the shared handler, which logs messages and reports to Sentry. Unexpected errors log their class name only.
- The test fetch runs in `flexJobQueue`: one Flex fetch at a time across the process, one per user, at most 20 waiting. It never holds an HTTP request open. The queue is in memory, so a restart drops waiting fetches, and their rows keep the last result.

**Other doors.** `brokerCredentials.test.ts` checks that the agent API, its middleware and the frontend demo never name broker credentials, and that the router is mounted only behind `ensureUser`. The sandbox sets `BROKER_TOKEN_KEY` to empty, so connections stay off there even with a developer key in `.env`.

**Security review (2026-12-02).** An independent review found one blocking issue. Sentry's Node SDK copies each incoming request body (up to 10 KB) onto error and transaction events by default. So a save that failed after its body was read could have sent the token to Sentry. `lib/sentry.ts` now tells the HTTP integration to keep no body for any `/api/v1/brokers` path. `sentryRequestBody.test.ts` runs the real SDK with a transport that keeps each event in the test. An ordinary route keeps its body there, and the broker route does not. With the fix removed, that test fails with the token in `request.data`. The review also led to two small changes. Broker responses send `Cache-Control: no-store`. A test checks that the broker error handler comes before the shared one in `index.ts`.

**Follow-ups from the review.**

- Disconnect needs a usable key, because the feature-off path touches no table. If the key is lost, users cannot delete their row until it is restored. Deleting the user still removes it.
- The test fetch has no per-user cooldown. The queue runs first in, first out and holds one fetch per user, so one user cannot starve the others. Many accounts could still fill the 20 places.
- Other routes still send their request bodies to Sentry, for example position amounts. `maxIncomingRequestBodySize: 'none'` would stop that for every route. It changes what every Sentry error shows, so it needs the owner's decision.

**Not built (proposals).**

- `npm run db:sync` copies the whole production database, so it also copies credential ciphertext to the developer's machine. The rows stay unreadable there (no production key), but excluding the table's data from that dump would be cleaner. It changes the private database access path, so it needs its own approval.

#### Phase 2 step 2b: Settings form (built 2026-12-02)

Settings → **IBKR Flex Connection** (`components/settings/IbkrFlexSettings.tsx`, `IbkrFlexForm.tsx`, pure helpers in `lib/ibkrFlex.ts`). It uses the step 2 routes and nothing else.

- Not connected: token, query ID and expiry fields, checked against the server's shapes before sending. **Save and Check** saves, then queues one check. A "How to get a token" guide lists the IBKR query settings the connector needs.
- Connected: token and account (last 4 only), expiry, and the last check. Expiry turns amber 14 days ahead and red once past. **Check Connection**, **Replace Token** and **Disconnect** (with a confirmation).
- While a check runs, the status polls every 2 s. TanStack pauses the poll in a hidden tab and resumes when the tab is visible.
- Saving or replacing a token waits while a check runs. The queue holds one check per user and answers 202 for a duplicate, and the running check's result is dropped for the old token, so a token saved then would stay unchecked (Codex review).
- Each change (save, check, disconnect) cancels status reads in flight, stores its own answer and reads the server again. A read that started earlier could otherwise land later, clear `testing` and stop polling (Codex review).
- Each server result code has its own next step. An unknown code reads as a generic failure.
- Token handling in the browser: the token lives only in the form's state, which unmounts after a save. The input is `type="password"`, skipped by password managers (`autocomplete="off"`, `data-1p-ignore`, `data-lpignore`) and masked in Sentry session replays (`data-sentry-mask`, besides the SDK's mask-all default). The save mutation uses `gcTime: 0` and is reset after it settles, because TanStack keeps mutation variables in its cache for 5 minutes by default. A test fails if the token stays in that cache.
- The dev demo still mocks no broker route (`brokerCredentials.test.ts`). In the demo, the section shows the load error from the local API.

Open:

- `unsupported` covers both a wrong query shape and a refused holding (a non-stock or a short). The form cannot say which. Storing a finer result code would let Settings name the exact query setting.

#### Phase 2 step 3: Flex vs Codex comparisons (built 2026-12-02)

Each Flex check now compares its report with the Codex sync closest to it in time, and stores the result. Nothing changes holdings.

- **When (retired 2026-12-16):** a daily job at 12:00 UTC (20:00 SGT) queued one check for each user with a saved token and a Codex sync recent enough to compare. When the Flex queue is full, the job waits for it to drain, so no user loses the day's check. **Check Connection** also compares. By 20:00 SGT IBKR has usually built the previous US day's report, and the Mac's 06:00 SGT sync is 6 or 7 hours before that report's close.
- **Which sync:** the `IbkrSyncRun` (`kind: 'sync'`) whose capture is closest to the Flex close, within 48 hours, from the nearest 10 runs on each side. A restored run still counts: its capture is a real broker read. The stored capture is validated again at the time it was read (`ibkrCaptureSnapshot(raw, now)`). A capture that no longer validates is skipped for the next closest.
- **Pure comparison** (`services/brokers/snapshotComparison.ts`):
  - The reads are hours apart, and each holds exactly the trades in its own list. So the two execution lists are paired in full, and the trades only one read lists, from the start of shared coverage on, must account for each quantity difference. A difference they account for is **explained**. Trades that predict a change that did not happen are **unexplained**, even when the quantities agree. Trades in a stock that neither read holds must cancel out, or they are unexplained.
  - This works in either order of the two reads. It also covers a Tokyo or Seoul fill that IBKR dates on the day after the Flex report: such a fill can come from 19:00 ET, before the 23:59:59 ET close. A first version replayed trades by time between the two reads, and review found that it failed in both cases.
  - Holdings match by conid. A ticker or currency mismatch on one conid is unexplained. Trades match holdings by bare ticker and currency, as reconciliation does.
  - Average cost passes within 0.1%. Outside that, trades only one read lists explain it.
  - Cash compares each currency's own balance, not USD: the reads use different FX rates. A zero balance that one read leaves out is ignored. A cash difference in a currency with trades between the reads is explained. Dividends, interest and FX conversions between the reads are not in either snapshot, so they show as unexplained.
  - Executions pair by id, then by fill (ticker, currency, side, quantity, time within 2 minutes), because the two APIs may number executions differently. An execution only one read lists is unexplained when both lists cover its time: from the later coverage start to the earlier of the Codex read and 5 hours before the Flex close. Without a start, Codex covers about 90 days.
  - Result: `match` (no differences), `explained` (all explained) or `differs`.
- **Storage** (`BrokerComparison`, migration `20261202150000_broker_comparisons`, one new table): the result and its details, keyed by user, connector, Flex close and Codex run, so a repeat replaces the row. The newest 30 per user stay. Details hold symbols, quantities and cash, so they never reach a log: logs carry the result code or the error class only.
- **Read:** `GET /api/v1/brokers/ibkr-flex/comparisons` (Clerk only, `no-store`, empty when connections are off). Disconnect deletes the user's comparisons, so a new connection, which may read another account, starts a new check. A comparison is stored only while its own connection's credential row is locked (`FOR KEY SHARE`). So a disconnect during a comparison waits for the write and then deletes it, and a reconnect never inherits it. A run against a local Postgres confirmed both.
- **Settings (removed in v1.77.1):** **Flex vs Codex Check** under the connection. It says where the check stands (the newest reports in a row without an unexplained difference; one report compared twice counts once) and lists each report. A report with differences expands to a table. Quantities and cash follow the global privacy toggle.

#### Statement costs (built 2026-12-03)

The first production comparison had one unexplained difference: one Oslo holding's average cost was about 4% lower in Flex than in the live API. The company had paid a distribution as a repayment of paid-in capital. Flex `costBasisPrice` deducts such a repayment. The live `average_price` does not. The gap matched one distribution per share.

- **Decision (owner):** holdings use IBKR's statement cost, and FolioBuddy notes every change to a holding's cost. The statement is the most accurate source for cost, but it is a day old. So a sync uses it only while the holding has not traded since the statement closed. On a trade day, the cost uses the live average until the next statement, which makes two notes.
- **Built:** each Flex read saves its costs, and each IBKR sync applies them under that rule. Each cost change writes a `PositionCostChange` note, listed under **Cost Changes** in the position's details. The comparison now marks every average cost difference as explained (**Expected: statement cost**). A sync's apply reads the report its preview read. A cost within 0.1% of the live average keeps the live average. Rule, storage and the Mac check: [IBKR runbook](../solutions/2026-10-02-ibkr-merlin-background-sync.md#statement-costs).
- **Mac check:** the worker and the browser helper verified that each cost equals IBKR's live average. They now accept a statement cost only when the checkpoint lists the statement and the rule holds against their own capture. They ask for statement costs explicitly, so an older installed worker keeps the live average until its Mac is updated.

Open:

- Flex `costBasisPrice` and the live average price can differ by any repayment of capital, so the comparison no longer checks average cost. The two APIs' execution lists are still compared. Widen a tolerance only with evidence from those rows.
- Flex lists stock trades only. If the Codex capture also lists FX or option trades, those show as unexplained executions. Filter them only after a real row shows one.
- A cash difference counts as explained by any trade in that currency, whatever its size. On a day with trades in every currency, cash is barely checked. The snapshots carry no trade prices, so a stronger check needs them first.
- When the Codex trade list starts after the earlier read (the month-to-date fallback, early in a month), trades in that gap are in neither list, so the comparison shows a false difference. It never shows a false pass.

### Phase 3: Tiger connector

Phase 0 passed, so Phase 3 uses the OAuth2 path. The statement path stays a fallback: a Tiger parser next to the unit-trust parsers in `statementParsers/`, with the same linear-regex and size rules.

1. ✅ **Done 2026-12-02.** `brokers/tigerOAuth.ts`: gateway reads (accounts, positions, prime_assets, filled_orders) with an access token → `BrokerSnapshot`. Fail closed on non-stock holdings, unknown markets, shorts and cash or securities that do not tally. → `tigerOAuth.test.ts` and `tigerSnapshot.test.ts`, with synthetic fixtures (`__tests__/helpers/tiger.ts`). Details below.
2. ✅ **Done 2026-12-14.** Credential storage: the owner connects Tiger in Settings through the device flow, requesting only the read scopes. The backend stores the refresh token in Phase 2's credential table and refreshes access tokens itself. Settings shows a reconnect-by date and warns before the refresh token expires. The credential is bound to the Tiger account chosen at connect time. Details below.
3. ✅ **Done 2026-12-15.** (Decision C replaced the button with the daily sync on 2026-12-16.) Reconciliation: the sync pipeline takes a storage location, and "Sync Tiger" on the Tiger broker group runs a server-read Tiger snapshot through preview, review, apply, checkpoint, verify and restore. A Tiger run changes only `storageLocation = 'Tiger'` rows, an IBKR run never touches them, and restore works (`tigerReconcile.test.ts`, `scripts/verify-tiger-sync.ts`). Details below.
4. Verification against real replies, as Phase 2 step 3 does for Flex: preview Tiger snapshots without applying them. Start with the open items below.

#### Phase 3 step 1: what was built and decided

Files under `packages/backend/src/services/brokers/`:

| File               | Job                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------- |
| `tigerOAuth.ts`    | Token checks, gateway calls, retries, rate limit, error mapping. Exports the connector |
| `tigerSnapshot.ts` | Gateway replies → `BrokerSnapshot`, with every fail-closed check                       |

`tigerOAuthConnector.fetchSnapshot({ accessToken, account })` implements `BrokerConnector`. `account` is the Tiger account id chosen when the owner connects. Refresh, storage, routes and the scheduler come in later steps.

**Read-only check.** Before any request, the connector decodes the JWT payload without verifying it. Tiger enforces the scopes, so this check only ever refuses.

- Every scope in the `scope` claim must match `api.<name>:read`. A missing or empty claim is refused too (409, `not-read-only`).
- Why an allowlist, not a check for the trade-write scope: it also refuses any write scope Tiger adds later. It also keeps that scope's literal name out of `services/brokers/`, so the "no order calls" scan in `brokerSnapshot.test.ts` stays strict.
- A token whose `exp` is less than 60 s away is refused as expired. A token that is not a JWT is refused as invalid.

**Read order and times.** Tiger data is live, so the connector reads positions twice:

1. `accounts`: the saved account must be in the token's grant, listed once, with `accountType` `STANDARD`. Paper and global accounts get a 422.
2. `positions` (`sec_type` `STK`). `readStartedAt` is when this read started.
3. `positions` once for each other class: `OPT`, `WAR`, `IOPT`, `FUT`, `FUND` and `CC`. `FOP` was on this list until the first real read (v1.75.3): the gateway refuses it with code 1010 (`sec_type unsupported value`), which failed the whole read. Futures options sit in the futures segment, which must hold no value and no cash. Any row with a non-zero `positionQty` gets a 422. A closed row (quantity 0) is ignored.
4. `prime_assets`.
5. `positions` (`STK`) again. `asOf` is when this read ended. Both stock reads must show the same contracts, quantities and costs, or the sync gets a 409 "sync again".
6. `filled_orders` (`sec_type` `STK`) from `asOf` − 90 days to `asOf`, following `nextPageToken`. `executionsFrom` is the start of that window.

**Holdings.** Only `secType` `STK` with multiplier 1. Shorts and other asset classes get a 422.

- Quantity is `positionQty`. Tiger marks `position` and `positionScale` as deprecated.
- Cost is `averageCostByAverage`, the average-cost basis that FolioBuddy keeps. `averageCost` is first-in, first-out.
- `marketValue` must equal `positionQty` × `latestPrice` (the Codex allowance).
- `instrumentId` is `contractId`. It must be a whole number from 1 to the Int32 maximum, or the snapshot is refused.
- Markets map through the IBKR venue table (`ibkrVenue`): `US` → USD with no suffix, `SG` → SGD with `.SI`. Any other market (for example `HK`), a currency that does not match, or a ticker with a dot (Tiger writes class shares with a dot, Yahoo with a dash) gets a 422.

**Cash and the securities tally.** The source is the `S` (securities) segment of `prime_assets`.

- Its `currency` is the base currency. Each `currencyAssets` row gives a cash balance and `forexRate` (that currency → base). A zero-balance row without a rate is skipped. A non-zero row or a held currency without a rate gets a 422.
- Currency cash × rate must tally with the segment's `cashBalance`. The stock market values × rate must tally with its `grossPositionValue`. Both use the Codex allowances (1% plus a small absolute amount), because the values are live and Tiger's docs show some rates with only 3 digits.
- The securities tally is a second guard, not the only one. The non-stock reads (step 3) catch other asset classes directly. Why both: Tiger keeps signs in segment totals, so a long and a short option of equal value could cancel out and pass the tally.
- Every other segment must hold nothing: no position value and no cash. An earlier draft accepted fund-segment cash when the securities segment listed `FUND` in `consolidatedSegTypes`. Codex review showed that the connector never adds that cash to the snapshot, so a sync would understate cash. Any other-segment cash now gets a 422 until a real reply shows how Tiger consolidates it.
- A non-USD base needs a USD rate row for `baseToUsd`.

**Executions.** One per filled order. The id is Tiger's global order `id`. It exceeds 2^53, so the connector quotes bare numeric `id` values before `JSON.parse`, and no digit is rounded. Quantity is `filledQuantity` ÷ 10^`filledQuantityScale`. The date is `latestTime` (the latest fill). An action other than `BUY`/`SELL` gets a 422. Non-stock orders, unfilled orders and fills after `asOf` are left out.

**Fetch.**

- `POST https://openapi.tigerfintech.com/gateway`, gateway version `2.0`, `Authorization: Bearer`. `timestamp` is UTC+8, as the Phase 0 spike sent it. Redirects are refused. Replies are capped at 5 MB and must be valid UTF-8. `data` may be an object or a JSON string.
- Rate limit: Tiger allows 60 calls a minute per method for account reads and 120 for orders. The connector reuses the Flex limiter (one call per 1.1 s and 10 per 61 s for each account and method), which is stricter. One sync makes 12 calls, plus one per extra order page (at most 20 pages). Nine of them are `positions` reads, which still fit in one limiter window.
- Retried, after 1, 2 and 4 s (Tiger's advice): HTTP 429, 502, 503, 504 and Tiger codes 5 (rate limited) and 2 (Tiger's own read timeout). Nothing else is retried.
- Errors (`TigerOAuthError.reason`): `token-expired`, `token-invalid` (HTTP 401, code 2400) and `not-read-only` (all 409). `forbidden` (HTTP 403, code 4, 409). `account` (409 or 422). `changed` (409). `rate-limited` (429). `unavailable` (503). `rejected` (502: codes 1, 1000, 1010 and anything unknown). `unsupported` (422).

**Token secrecy.** Every error is fixed text with no `cause`. The token goes only into the Authorization header. `tigerOAuth.test.ts` plants the token and the account id in fetch errors, HTTP error pages, Tiger error messages and refused data, then checks the message, stack, `inspect` output and every logger call. Two deliberately planted leaks (the fetch error text in a message, the token in a log call) made 4 of those tests fail. No Tiger URL carries the token, but `lib/sentry.ts` excludes the whole `tigerfintech.com` domain anyway, so broker calls stay out of Sentry.

**Open for later steps.**

- Built from Tiger's public docs and the Phase 0 field names only. No raw Tiger reply was saved, and the spike token expired. Step 4 must confirm against a real reply: the `prime_assets` segments (`currencyAssets`, `forexRate` direction, how fund cash appears), `marketValue` = `positionQty` × `latestPrice`, bare numeric order ids, `latestTime` as the fill time, the `filledQuantityScale` meaning and the `nextPageToken` name. Any mismatch fails closed (422), so nothing wrong is written in the meantime.
- The account may not support every non-stock `sec_type`. If Tiger answers one of them with an error instead of an empty list, every sync gets a 502 until step 4 adjusts the list. That fails closed, but it blocks syncs.
- Tiger's docs do not say how the gateway answers an expired bearer token. The connector refuses expired tokens itself. A different reply maps to `rejected` until a real one is seen.
- `filled_orders` may filter by order creation time. A good-till-cancelled order placed before the window and filled inside it would be missing. Reconciliation then asks for review instead of closing the holding, so the risk is a review prompt, not a wrong write.
- ✅ Step 2 set `accountRef` to the last 4 characters of the Tiger account, so a saved credential refuses another account.
- The connector imports `FlexRateLimiter` from `ibkrFlex.ts`. Once Phase 2 step 2 merges, move it to a broker-neutral file and name.

#### Phase 3 step 2: what was built and decided

Built 2026-12-14. The owner connects, checks and disconnects Tiger in Settings. Nothing here changes the portfolio: a check reads one snapshot, records a result code and drops the snapshot. Steps 3 and 4 use it.

| File                 | Holds                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `tigerAuth.ts`       | Tiger's OAuth2 endpoints: discovery, device login, token poll, refresh, revocation       |
| `tigerLogin.ts`      | Device logins in progress (in memory): start, poll loop, cancel, failure codes           |
| `tigerConnection.ts` | Wiring: saves an approved login, runs a check, disconnects                               |
| `credentialStore.ts` | The Tiger rows: save, status, refresh-token rotation, fetch, delete (still the only one) |

**No migration.** The Tiger row seals one JSON value: `{ v: 1, refreshToken, account }`. The gateway needs the whole account id, so it is encrypted with the token and never stored in plain text. `accountIdLast4` holds the last 4 characters, as for IBKR. `tokenLast4` is empty: the owner never sees or types a Tiger token. `expiresAt` is the reconnect-by date.

**Setup.** Tiger needs two settings. A missing or malformed one turns Tiger off (`available: false`), and the server still starts.

- `BROKER_TOKEN_KEY`, as for IBKR Flex.
- `TIGER_OAUTH_CLIENT_ID`: the id of the public OAuth client FolioBuddy registered at Tiger. It is not a secret. `packages/backend/scripts/register-tiger-client.ts` registers the client (RFC 7591, device login and refresh grants, read scopes only) and prints the id. The client name appears on Tiger's consent screen. `sync-backend-env.yml` copies the repository variable to Coolify.

**Routes** (`routes/brokers.ts`, behind Clerk `ensureUser` only, `Cache-Control: no-store`):

| Route                 | Does                                                                              |
| --------------------- | --------------------------------------------------------------------------------- |
| `GET /tiger`          | Status: connected, account last 4, reconnect-by date, last result, check, login   |
| `POST /tiger/login`   | Starts a device login, or answers with the one already waiting (202)              |
| `DELETE /tiger/login` | Cancels a login in progress (204)                                                 |
| `POST /tiger/test`    | Queues one Tiger read that checks the saved connection (202)                      |
| `DELETE /tiger`       | Disconnect: deletes the row and revokes the token at Tiger. Answers `{ revoked }` |

**Device login.**

1. `POST /tiger/login` reads Tiger's discovery document and asks for a device code with the three read scopes. Settings gets the short user code and Tiger's approval link. The device code stays in server memory.
2. The owner signs in to Tiger, opens the link, selects one account and approves. Settings lists these steps, with sign-in first (the Phase 0 finding).
3. The server polls Tiger's token endpoint at Tiger's interval. `slow_down` adds 5 s. Up to 4 failed polls in a row (Tiger unreachable or busy) are retried, and the fifth ends the login. The login ends at Tiger's deadline.
4. On approval the server checks the tokens, lists the accounts with one gateway call, seals and saves the credential, and queues a check.

- **Discovery is pinned.** The issuer must be `https://openapi-oauth2.tigerfintech.com`, and each endpoint must be an HTTPS URL on that host. Redirects are refused, and replies are capped at 64 KB.
- **Read-only, checked on every token.** The reply's `scope` and the access token's own claim must name read scopes only (the connector's allowlist). A token that fails is revoked at Tiger and never saved. A refresh is checked the same way.
- **One account.** The login must cover exactly one live universal account. The gateway's `accounts` reply is narrowed by the access token's `accounts` claim when that claim is a plain list. The claim is read without verifying the token, so it can only narrow the list. Zero accounts gives `no-account`. Several accounts make the login wait for the owner to choose one in Settings (v1.75.2). The first real login showed why: the owner selected one account on Tiger's consent screen, and Tiger's reply still listed more than one live account. The first design refused such a login, so the owner could not connect at all. During the choice the tokens stay in server memory for at most 10 minutes. A choice, a cancel or the deadline ends it, and the tokens are revoked unless the choice saves. Settings gets the last 4 characters of each account and a random choice id. The owner's choice names a position in that list, so no whole account id passes through the browser. A server restart during the choice drops the tokens without revoking them. No one holds them then, and Tiger ends them when they expire. Open from the security review: revoke waiting tokens on shutdown, and tell apart two accounts that end in the same 4 characters. Not known yet: whether the token can read the accounts the owner did not select on Tiger's screen. FolioBuddy reads only the chosen account.
- **Reconnect keeps the account.** A login for another account changes nothing and answers `account-changed`. The save reads the row, compares the whole sealed account id (two accounts can share their last 4 characters), then writes with a compare-and-set on the IV that was read. To connect another account, the owner disconnects first.
- **Reconnect revokes the old token.** The refresh token a reconnect replaces is revoked at Tiger, best effort. The compare-and-set makes sure the revoked token is the replaced one.
- **Cancel means not saved.** The save checks for a cancel right before it writes, after the gateway call. A cancel or disconnect also waits for a save already in flight, so a disconnect deletes and revokes what that save wrote. A cancel during the start request drops the login.
- **Tokens nobody holds are revoked.** That covers a cancelled login whose tokens still arrive, a login that could not be saved, a refresh token that arrives after a disconnect, and a rotated token whose save failed.
- **Limits.** One login per user. A second start answers with the waiting login, so it asks Tiger for nothing. One user starts at most one new login in 15 s and queues at most one manual check in 30 s (429 otherwise), so no user makes the server flood Tiger through FolioBuddy's one client id. At most 20 logins wait at once. Failure codes stay 10 minutes. The state is in memory, so a restart drops logins in progress and the owner starts again.

**Refresh and rotation.** Each check exchanges the refresh token for a 1-hour access token. Tiger may answer with a new refresh token. The store saves it before the connector runs, with `WHERE iv = <the IV that was read>`, so a reconnect or disconnect during the refresh wins. Checks run in their own queue (`tigerJobQueue`), one per user at a time, because two refreshes at once would make one fail. `POST /tiger/login` answers 409 while a check runs, and `POST /tiger/test` answers 409 while a login waits, so a reconnect never replaces the credential under a running refresh.

**Reconnect-by date.** `expiresAt` is the login time plus the lifetime Tiger's reply states, or 15 days (Tiger's documented limit) when it states none. A refresh moves the date only when Tiger states a lifetime, whether or not it rotates the token. Settings warns 5 days ahead. The date is advice: the result of a real refresh (`token-expired`) is what tells the owner to reconnect.

**Disconnect.** The row is deleted first, then the refresh token is revoked at Tiger. The delete names the IV that was read, and reads again when a check rotated the token meanwhile. So the token revoked is the token deleted. When Tiger does not confirm, the route answers `revoked: false`, and Settings tells the owner to remove FolioBuddy under Authorized Applications in Tiger.

**Settings** (`components/settings/TigerSettings.tsx`, `TigerPanels.tsx`, helpers in `lib/tiger.ts`). No token passes through the browser. The status polls every 5 s while a login waits or a check runs. The poll pauses while the tab is hidden (the owner is on Tiger's site), and the status is read once when the owner comes back. A login can wait 10 minutes, so a faster poll could use up the API rate limit (200 requests in 15 minutes). The approval link renders only as an HTTPS link, in a new tab. Each result code and each login failure code has its own next step. The dev demo still mocks no broker route.

**Security review.** An independent review found no path for a token, a device code or a whole account id into a reply, a log or an error, and no cross-user path. Its lifecycle and abuse findings are fixed above: cancel during a save, disconnect during a rotation, the old token on reconnect, a rotation whose save fails, per-user cooldowns, and a check started during a login.

**Verified.** Unit tests cover the endpoints, the login manager, the store and the routes, each with planted secrets that must not reach a reply, a log or an error. `scripts/verify-broker-credentials.ts` checks the Tiger rows on real PostgreSQL in CI: sealed bytes, the primary-key refusal for another account, rotation and disconnect. Not verified: any call to Tiger itself. No client is registered yet, and the Phase 0 token expired.

**Open, for step 4.**

- The whole flow against Tiger: the device and token replies, whether Tiger rotates refresh tokens, whether a reply states the refresh lifetime, and what the `accounts` claim holds when the owner selects one account.
- The 15-day lifetime. The Phase 0 check planned for 2026-12-17 cannot run, because that token expired. The first real connection answers it.
- Whether Tiger's client registration expires.
- **Device-code phishing: closed for now in step 3.** A signed-in FolioBuddy user could start a login and send the code and Tiger's link to another Tiger customer (RFC 8628 section 5.4). Step 3 limits starting a login, choosing an account and syncing to `ADMIN_USER_IDS`. To open Tiger to other users, first move to Tiger's authorization-code flow with PKCE, which ties the approval to the browser that started it.
- Whether revoking the replaced refresh token on reconnect also ends the new one. RFC 7009 says it should not. If it does, the check after the first reconnect fails with `token-expired`.
- A refresh that times out after Tiger already rotated the token loses the new token. The next check answers `token-expired`, and the owner reconnects.
- Not done: the approval link's host is not pinned (HTTPS only, from Tiger's pinned endpoint), the discovery document is not cached, and the cap of 20 waiting logins is shared by all users.
- A 5xx from a Tiger route shows the generic connection hint in Settings, as every other route does. The fixed Tiger text reaches the owner only for 4xx answers.

#### Phase 3 step 3: what was built and decided

**Owner decisions (2026-12-15).**

- Tiger rows reuse the `Position` columns `ibkrContractId`, `ibkrSyncedAt` and `ibkrCash`. A rename to broker-neutral names is a later task.
- The trigger is a "Sync Tiger" button with a review before each save. There is no scheduled Tiger sync. (Superseded by Decision C: a daily sync with no button.)
- Connecting Tiger is limited to `ADMIN_USER_IDS`.

**Built.**

- Migration `20261215100000_sync_run_location`: `IbkrSyncRun.storageLocation` (default `'IBKR'`, which backfills every existing run), and the unique index on `Position` becomes `(userId, storageLocation, ibkrContractId)`. The migration is safe to deploy before the new code: the old release inserts runs without the column and gets `'IBKR'`, and it only writes IBKR rows.
- `ibkrSyncService.ts` takes `storageLocation` (default `'IBKR'`) and, for a broker read, a parsed `BrokerSnapshot`. Row selection, the cash row, the earlier-run check, restore and the run list all use the run's location. The IBKR golden digests in `ibkrReconcile.test.ts` did not change.
- `services/brokers/tigerSync.ts`: read, hold, apply, verify, list runs, restore. The read goes through `tigerJobQueue`, so one user has one Tiger call at a time.
- Routes in `routes/brokers.ts`, behind Clerk `ensureUser` only: `GET /tiger/sync`, `POST /tiger/sync/preview`, `POST /tiger/sync/apply`, `DELETE /tiger/sync`, `GET /tiger/sync/runs`, `POST /tiger/sync/restore`, `POST /tiger/cash-position`. Every body is a strict Zod object.
- Frontend: `TigerSyncButton.tsx` on the owned Tiger broker group (shown only when Tiger is connected and the user may sync), the shared `SyncChangeList.tsx` for the IBKR and Tiger reviews, and `TigerSyncHistory.tsx` for undo.

**Decided, and why.**

- **The previewed snapshot stays in server memory.** A preview holds the parsed snapshot for 10 minutes (at most 20 previews). Apply takes only the 64-character `previewState` the owner reviewed and writes exactly the held snapshot. A second read at apply time could never match, because the state hash includes the read times. The browser receives the review rows and cash balances, the same data the IBKR review shows, and never the raw snapshot. A server restart drops the preview, and the owner syncs again.
- **A sync is refused if the connection changed.** The write transaction locks the credential row (`tigerConnectionHeld` in `credentialStore.ts`) and compares its connect time and account with the ones the snapshot was read under. A reconnect keeps the row and its connect time, so starting a login also drops the held preview, and preview and apply answer 409 while a login is in progress. Disconnect drops the preview before and after it deletes the credential.
- **The admin limit covers syncing too.** Login start, account choice, the cash row, preview and apply answer 403 for a user outside `ADMIN_USER_IDS`. Status carries `canConnect`, and Settings shows a sentence in place of the button. Status, check, cancel login, disconnect, run list and restore stay open to the signed-in user, so a user who loses admin rights can still remove a connection or undo a sync.
- **IBKR runs do not name their location.** An IBKR run is created without `storageLocation` and takes the column default. That keeps the IBKR golden digests byte-identical. Tiger runs set it.
- **Rows with no storage location sit outside the new unique index.** Postgres treats NULLs as distinct in a unique index. A sync links only rows at a named location, and a linked row cannot change its location, so a NULL-location row never holds a contract id.
- **A Tiger run stores the normalized snapshot without its trade list.** The saved run keeps the holdings and cash that the review showed. The trade list is used during the sync (a closed holding needs its closing sales) and is then dropped. The replay hash still covers the whole read.
- **Security review (2026-12-15), no must-fix finding.** Fixed from it: the saved run dropped the trade list, a login that is still starting also blocks a sync, and a failed read leaves memory after 10 minutes.
- **The first sync changes average cost.** It links each Tiger stock row to its contract id and sets the average cost to the average Tiger reports. Each change writes a `PositionCostChange`, and the run's checkpoint can restore the earlier values.
- **Manual edits follow the IBKR rules.** A linked Tiger holding keeps its instrument, broker and ownership, and the Tiger cash row is changed by a sync only. Unlike IBKR, its currency balances cannot be edited by hand.

**Not verified.** No sync has run against a real Tiger account. The connector's reply shapes are still the documented ones (step 4), and a shape that differs stops the read with a fixed message and saves nothing.

### Daily automatic sync (built 2026-12-16)

Decision C, for IBKR Flex (Phase 2 step 4) and Tiger. Branch `claude/broker-auto-sync`, version 1.77.0.

**Built.**

| Piece                                                                                                                                 | Where                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flex through the reconcile: the statement cost is the report's own `costBasisPrice`, and the stale check allows for a late Asian fill | `ibkrSyncService.ts` (`staleMarginMs`, `StaleBrokerReadError`)                                                                                                      |
| One review session for both brokers: preview in server memory, apply takes only `previewState`, connection held during the write      | `services/brokers/brokerSyncSession.ts`                                                                                                                             |
| The routine boundary                                                                                                                  | `services/brokers/autoSyncPolicy.ts`                                                                                                                                |
| One run: claim, read, preview, classify, apply, verify, record                                                                        | `services/brokers/brokerAutoSync.ts`                                                                                                                                |
| The hourly tick (`10 * * * *` UTC) and the queues                                                                                     | `services/scheduler.ts`, `services/brokers/autoSyncQueue.ts`                                                                                                        |
| The run record                                                                                                                        | `BrokerAutoSync` table, `services/brokers/autoSyncRecord.ts`                                                                                                        |
| The hour                                                                                                                              | `User.brokerSyncHour`, `lib/brokerSyncSchedule.ts`, `GET/PATCH /users/me/preferences`                                                                               |
| The IBKR review                                                                                                                       | `services/brokers/ibkrFlexSync.ts`, routes `/brokers/ibkr-flex/sync`, `/sync/preview` and `/sync/apply`                                                             |
| Status and dismiss                                                                                                                    | `GET /brokers/sync/status`, `POST /brokers/sync/dismiss`                                                                                                            |
| Frontend                                                                                                                              | `BrokerSyncStatus.tsx` and `BrokerSyncReview.tsx` on the broker groups. `BrokerSyncScheduleSection.tsx` and `BrokerSyncSummary.tsx` (history with undo) in Settings |

Migration `20261216090000_broker_auto_sync` only adds a nullable column and a table, so it is safe to deploy before the code.

**The routine boundary** (`autoSyncPolicy.ts`, review fixes 2026-12-16). A run saves only when the owner's rows at the location still equal the `after` checkpoint of that location's newest `IbkrSyncRun`, that run is not undone, and every changed holding row:

- was linked to its broker contract by an earlier sync, and keeps that contract.
- stays open (a quantity above zero stays above zero).
- has no "Held for Others" row for the same asset at the same location, when its quantity changes.
- changes its quantity by exactly the net of the broker's own trades in that stock since the row's last sync (within 1e-6 shares). The trade list must start at or before that sync.
- keeps its average cost within 10% (`COST_JUMP_LIMIT`) when it has no trade since its last sync, and never moves it to zero.

The wider Flex window: for a row in JPY, KRW, TWD or SGD, a Flex run also counts trades from up to 5 hours 2 minutes before the last sync. Those venues open before midnight US/Eastern, and IBKR dates their fills on the next trade date, so the earlier report left them out. For USD, NOK and GBP the earlier report already held every fill in that window, so the window would count them twice. The snapshot does not carry the Flex trade date, so the rule goes by currency (`NEXT_TRADE_DATE_CURRENCIES`). Taipei and Singapore open before midnight US/Eastern too, so they join Tokyo and Seoul.

Average cost and the cash balances on such rows are routine, because the reconcile takes them straight from the broker. The preview must also hold exactly one cash row. Anything else saves nothing and records `needs-review` with a fixed reason:

- `edited`: the newest run at the location was undone, or the rows changed after it. Any change to a checkpoint field counts, including notes and position history, and so do added and removed rows. The run decides again inside the save's `Serializable` transaction, after the connection check, so an edit, an undo or a new custody row that lands after the first decision stops the save.
- `refused`: the reconcile refused the read. That covers a broker holding with no matching row, an unlinked row the broker lacks, a missing or ambiguous cash row, an unsupported row or currency, and a missing holding without its sale evidence.
- `new-link`: a first-time link, or no run exists at the location yet. The first save at a broker is always the owner's review.
- `closes`: a holding would close.
- `custody`: a quantity change on an asset that also has a "Held for Others" row at the location, of any storage type. The broker total may include the shares held for others.
- `unexplained-quantity`: a split, shares moved between accounts, or a trade list that does not reach the last sync.
- `cost-jump`: the cost bound above.
- `unverified`: the save went through, but the second read did not match, or the second read failed. The run id is kept, so Settings can undo it.

An `edited` notice comes back each day until the owner saves one review, because the rows still differ from the newest run. Dismiss does not clear the cause. A hand-entered IBKR cash balance is a run of its own (`kind: 'cash'`), so the next newer report replaces it, as the Mac sync did.

A saved review ends only the notices of runs that started at or before its read started (`markAutoSyncReviewed` with the session's `readAt`). A later run may have read newer data, so its notice stays. Dismiss ends every waiting notice.

A read with no change is still saved (result `no-change` with a run id), as a manual "Save Check" was. That keeps the sync time and the converted cash current. A stale report (`StaleBrokerReadError`) or a report that is already saved is `no-change` with reason `stale` or `already-saved`, not an error.

**Fail closed.** No connection → `reconnect` (`not-connected`). A failed read → `reconnect` when the owner must act in Settings (expired or invalid token, IP or query refusal, account change, unreadable secret, refused or expired grant), else `failed` with the fixed result code. A disconnect or reconnect during the write → `failed` (`disconnected`). A 4xx refusal from the reconcile → `needs-review` (`refused`). Any other error → `failed` (`error`). Logs carry the connector, the result and the reason code, or the error class. Never a symbol, a quantity, cash, a token or an account id.

**The default hour: the local hour that holds 13:00 UTC** (21:00 in Singapore, 22:00 in Tokyo, 8:00 or 9:00 in New York).

- IBKR has normally built the report for the previous US session by 12:00 UTC (Phase 2 step 3). One hour later leaves a margin.
- At 21:00 SGT the Asian markets are closed and the US market has not opened. No trade is likely during the read.
- The 05:00 SGT snapshot comes 8 hours later, so it includes the synced values.
- A half-hour zone still starts after 12:00 UTC (18:00 in Kolkata = 12:30 UTC).
- The default follows daylight saving: it is computed for each day.

**Schedule and claim.** The tick runs at minute 10 of every UTC hour. A user is due when the chosen local hour (in `snapshotTimezone`) has started within the last 3 hours, so a restart or a late tick catches up. Each due user and connector runs on that broker's queue (`flexJobQueue`, `tigerJobQueue`), one at a time. A run first inserts its `BrokerAutoSync` row. The unique key `(userId, connector, scheduledLocalDate)` makes a second instance's insert fail (P2002), so each day runs once. The tick also skips a claimed day before it queues.

**Tiger.** The scheduled Tiger run skips a user outside `ADMIN_USER_IDS`, with no claim and no read. It also waits while a Tiger login is pending, choosing or starting.

**The run record.** `BrokerAutoSync` keeps the result (`synced`, `no-change`, `needs-review`, `reconnect`, `failed`), the reason code, the saved run id and the times. The newest 30 per user and connector stay. A run still `running` after 2 hours reads as `failed` (`interrupted`). Save or dismiss marks a review as done. Disconnect deletes that connector's records.

**Two writers.** The Mac (Codex) path stays as the backup. Its daily worker on the Mac is still on until the owner runs Phase 4 step 1.

- A Flex report counts as stale when any IBKR row or cash edit is newer than its close minus 5 hours 2 minutes. So Flex never overwrites a Mac sync that saw a late Asian fill. That closes the Phase 2 step 1 known edge.
- The Codex path keeps its own stale check, so an older Mac capture cannot overwrite a newer Flex save.
- The Mac worker runs at 06:00 SGT, 15 hours before the default Flex run. Both can run on the same day without a conflict. The cost: the IBKR rows can move twice a day until Phase 4 step 1.

**The comparison job is retired.** The daily Flex-vs-Codex cron (`queueDailyFlexComparisons`) is gone. **Check Connection** in Settings still compares and saves statement costs. The automatic Flex run and the IBKR review also save statement costs, so the Mac backup keeps current costs. The **Flex vs Codex Check** section left Settings in v1.77.1, because it still promised a daily comparison. The `/comparisons` route and the `BrokerComparison` table stay, with no screen that reads them.

**Frontend.** **Sync IBKR** and **Sync Tiger** are gone. Each owned IBKR and Tiger broker group shows a muted line with the last daily sync. Tiger adds its reconnect-by date. After the grant runs out, the line says "Reconnect Tiger in Settings". On `needs-review`, a notice on the group opens the review: a fresh preview, then **Save Changes** or **Dismiss**. Sync History with undo moved to Settings, under each connection. Settings → **Broker Sync** sets the hour. The Mac path is now named **IBKR Mac Sync**.

**Not verified.**

- No automatic run has read a real IBKR or Tiger account. No production run exists yet.
- `scripts/verify-broker-auto-sync.ts` (claim race, record, review scoping, the decision facts for no run, an owner edit, custody and an undo, one routine save and one `needs-review` against real Postgres) runs in CI only. This Mac has no Postgres.
- The Portfolio status line and the review dialog were checked in unit tests only. The demo and the sandbox hold no broker connection.
- Tiger's refresh lifetime (15 days) is still unconfirmed. A daily read may not extend it. The reconnect-by date is the one Tiger reported at connect time.

**Known limits (not fixed).**

- A run cut off by a restart records `interrupted` and does not retry that day, because its claim exists. A crash after the save and before the record also shows `failed` (`interrupted`), though Sync History lists the saved run.
- Undo works on the newest run only, so the daily `no-change` runs must be undone first before an older run can be undone. Sync History lists 10 runs, about 10 days.
- On a token replacement, the IBKR Flex account check compares only the last 4 characters of the account id.
- Tiger lists whole orders, not single fills. A partial fill that spans a sync gives `unexplained-quantity`, so it needs a review.
- A Flex cost skips the 0.1% rule that the Mac path applies to statement costs. When Mac and Flex runs alternate, a cost can flip between the two values each day. The cost bound stops a flip above 10%.
- A custom hour before 12:00 UTC reads the previous day's report, because IBKR builds the new one at about 12:00 UTC.
- `components/portfolio/ibkrDirectSync.ts` (the Mac on-demand sync) has no button now. It stays for the backup, with its tests.

### Phase 4: demote the Codex path to a manual backup

1. **Owner step, still open (2026-12-16).** Turn off Merlin's daily worker schedule with `npm run ibkr:worker:remove`. That command keeps the keys and private evidence. → verify: no Codex run appears the next morning, and the Flex run does.
2. Keep the helper, worker, pairing and permit code and their tests. Do not delete them.
3. Add a short "Use the Mac backup" section to the IBKR runbook. → verify: one manual backup run reaches "Synced and verified".

## Multi-user credential security

Every FolioBuddy user connects their own brokers. A user's broker credential is never visible to anyone, including the owner and admins.

- **Each user brings their own credential.** IBKR: the user pastes their own Flex token and query ID in Settings. Tiger: the user approves our client on Tiger's site, and the backend receives a refresh token. FolioBuddy never holds a shared broker key.
- **Write-only after saving.** The browser sends a credential once, over HTTPS, to an owner-only route. No API ever returns it. Settings shows only the connector, the last 4 characters, the expiry and the last sync result.
- **Encrypted at rest.** AES-256-GCM, with a random IV per value and the user id and connector bound in as associated data, so a ciphertext copied to another user's row fails to decrypt. The key, `BROKER_TOKEN_KEY`, lives only in the server environment (GitHub secret → Coolify via `sync-backend-env.yml`). It is never in the repo, the database or the frontend. Database backups therefore hold only ciphertext.
- **Decrypted only inside the connector call.** The plaintext lives in memory for one request to the broker. It is never put in logs, Sentry events, error messages, sync-run records or API responses. Broker URLs that carry the token (Flex puts it in the query string) are never logged.
- **Not reachable through other doors.** The agent API (`AGENT_API_KEY`), admin routes and the demo/sandbox never read the credential table. `brokerCredentials.test.ts` enforces this.
- **Revocable.** Disconnect deletes the ciphertext. For Tiger it also calls Tiger's revocation endpoint. Users can also revoke on the broker's side.
- **Key rotation.** The ciphertext records a key version, so `BROKER_TOKEN_KEY` can be rotated by re-encrypting rows.
- **The public repo holds no credential.** Spike credentials stay in `~/.foliobuddy/broker-spikes/` (outside any git repo). The global pre-commit secret scanner blocks `.env` files and key shapes.
- **IP lock: optional, off by default (owner decision, 2026-12-02).** Locking a token to our server means showing every user the backend's outbound IP, and the API sits behind a tunnel that keeps the origin IP hidden. So Settings does not show the IP by default. The defence is the token itself: it is report-only (never trading), it expires on the lifetime the user picks, and the user can regenerate it in IBKR at any time. Settings recommends a lifetime of 3 months or less and shows the expiry. A user who wants the lock can opt in, and only then does Settings show the IP to allowlist. The accepted risk: a stolen unlocked token can read that user's account data from anywhere until it expires.

## Security checklist

- No connector can place, change or cancel an order. The broker enforces this, not only our code.
- Tokens encrypted at rest, never sent to the frontend after saving, never logged.
- One credential per user and connector. Ownership checks on every route (`id` + `req.userId`).
- Rate-limit manual "Sync now" requests per user.
- Every apply keeps today's checkpoint, readback verification and restore.
