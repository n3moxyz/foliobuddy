# Daily IBKR sync on your own Mac

> **Status (2026-12-16, v1.77.0):** the **Sync IBKR** button is gone. IBKR Flex now syncs once a day on the server ([daily automatic sync](../plans/2026-12-01-read-only-broker-connectors.md#daily-automatic-sync-built-2026-12-16)). The Mac path below is the backup. Settings names it **IBKR Mac Sync**. Turn off its daily schedule with `npm run ibkr:worker:remove` (Phase 4 step 1 of that plan). Steps below that say "press Sync IBKR" no longer apply.

Each signed-in FolioBuddy user can run a daily worker on their own Mac without a FolioBuddy browser tab,
native Save dialog, or chat message. It reuses the existing read-only Interactive
Brokers connector through Codex. This avoids a separate gateway and daily gateway
login. Expired connector access still requires the owner to reconnect it.

The owner explicitly authorized this new, revocable app permission. The browser
helper and general agent API have not gained background write access. The existing
**Sync IBKR** still uses a paired browser's local Mac helper. A phone or unpaired
browser can send an on-demand request to the owner's connected Mac.

## On-demand sync from a phone

Press **Sync IBKR** in Portfolio. The connected Mac checks for requests once per
minute while it is awake and online. The toast shows when the Mac starts and
reports the verified result. Closing the app leaves the request on the server.
Check **Settings → IBKR Daily Sync** for the latest verified run.

Only the signed-in owner can queue and read a request for the active grant on
their IBKR cash position. Repeated taps share the active request. An unclaimed
request expires after five minutes. A claimed request expires after ten minutes
if the Mac has created no preview. If the attempt is unresolved, FolioBuddy
keeps the existing review guard and reports that verification is unconfirmed.
A request before the daily hour leaves that day's scheduled run due. At the
daily hour a queued request and the scheduled run use one capture.

Deploy the backend migration before updating the worker. On an enrolled Mac,
run `npm run ibkr:worker:setup -- --enable` from the updated workspace. The
installer retains the grant, key, schedule and unresolved-run guard. The server
accepts on-demand requests after the updated worker makes its first signed check.

## Setup and activation

1. Deploy the additive database migration and backend before the frontend. The
   backend's signature audience defaults to `https://api.foliobuddy.xyz`; no new
   production secret or environment variable is required.
2. On your own Mac and macOS user profile, use Node 20+ and the current bundled Codex CLI with its existing IBKR
   connector. In the owned IBKR cash panel, choose **Connect a Mac** and use its
   setup command: `npm run ibkr:worker:setup -- --cash-position-id '<cash reference>' --name '<your Mac name>'`.
   The public reference pins the intended portfolio before any broker read.
   Setup prepares the runtime, generates an Ed25519 key locally and produces
   **public enrollment JSON**; it does not enable the schedule yet. If setup stops, it
   prints the reason when that reason is one of its fixed refusals. Errors that could
   contain paths or provider output keep the generic message.
   The private key remains on that Mac, mode `0600`, under the ignored private worker
   directory. Never paste a private key, Clerk token, broker credential or `.env`.
3. In the signed-in FolioBuddy portfolio, edit the owned **IBKR Cash & Debt**
   position. Under **Daily Sync → Connect a Mac**, paste the public connection
   details, review the scope and select **Authorise Daily IBKR Sync**. This binds
   that device to the signed-in owner and that exact cash anchor. Public enrollment
   expires after 24 hours; rerun setup to refresh it without replacing the key.
4. From that Mac’s workspace, run
   `node scripts/ibkr-sync-worker/worker.mjs "$PWD" --once`. Check **Synced and
   verified**, the broker source timestamp and the private independent readback.
   Then enable the schedule with `npm run ibkr:worker:setup -- --enable`.
   Installation, an authorization
   record, or a saved database write alone does not verify the migration.
5. Only after that production rehearsal succeeds, pause the old local Codex
   heartbeat using the supported automation tool. Preserve its prompt and schedule
   for recovery. Until then the old schedule stays active.

The LaunchAgent checks once a minute, starts at login, and attempts one run per
Singapore date after 06:00. Its due check explicitly uses `Asia/Singapore`; changing
the Mac’s system timezone does not change the schedule. It catches up on a missed
morning when the Mac becomes available. It must be awake, logged into its macOS user
session and able to reach Codex, IBKR and FolioBuddy. A locked screen is supported;
sleep, logout, shutdown, expired access or a network outage can stop a run. No power,
FileVault, TCC, network or broker security settings are modified by setup.

`npm run ibkr:worker:remove` stops/removes this worker's LaunchAgent and retains its
keys and private evidence. **Daily Sync → Disconnect \<Mac name> → Disconnect**
revokes the server permission. **Settings → IBKR Daily Sync** also lists active
connections and can disconnect them after a cash entry moves or becomes ineligible.
Revocation takes effect for future transactions;
a transaction already committed before revocation remains in the checkpoint log.
The other Mac's browser helper remains independent. Schedule installation, updates
and removal refuse an active or unresolved worker lock instead of interrupting it.
To use a disconnected Mac again, follow [Reconnect a disconnected Mac](#reconnect-a-disconnected-mac).

## Reconnect a disconnected Mac

Disconnecting retires that Mac's key. FolioBuddy keeps the revoked grant in the cash
position's history and refuses any enrolment that reuses its device ID or key, even with
a fresh signature. Rerunning setup without `--rotate` signs the old key again, so
**Authorise Daily IBKR Sync** fails with "These connection details reuse a key that was
authorised before…". When setup keeps a key, it says so and prints the same command
with `--rotate` added.

To reconnect the same Mac to the same IBKR cash position:

1. Resolve any blocked or unverified run first, with the owner-reviewed recovery in
   [Failures and recovery](#failures-and-recovery). Rotation never clears one. The Mac keeps
   its local crash guard and the cash position keeps its unresolved attempt, so a new key
   starts blocked too. Setup also refuses to run while a worker lock remains.
2. In that Mac's FolioBuddy folder, run the setup command from **Daily Sync → Connect a Mac**
   with `--rotate` at the end:
   `npm run ibkr:worker:setup -- --cash-position-id '<cash reference>' --name '<your Mac name>' --rotate`.
   Setup moves the old key and configuration to `.local/ibkr-worker/retired/<old device ID>/`,
   generates a new key and device ID, and writes new public connection details. Checkpoints,
   private evidence and crash guards stay where they are.
3. Paste the new details under **Daily Sync → Connect a Mac**, review the scope and select
   **Authorise Daily IBKR Sync**.
4. Run `node scripts/ibkr-sync-worker/worker.mjs "$PWD" --once` and check **Synced and
   verified**. This also covers today if a scheduled run already tried a key that wasn't
   authorised. That run is recorded as failed, not blocked. An installed schedule uses the
   new key from its next run. If you removed it with `npm run ibkr:worker:remove`, enable it
   again with `npm run ibkr:worker:setup -- --enable`.

Only rotate after **Disconnect**. Authorisation refuses a new key while the cash position
still has a connected Mac, so rotating a connected Mac stops its sync until you disconnect
the old grant and authorise the new key. If public connection details expired before you
authorised them, rerun setup without `--rotate`; that refreshes them with the same key. To
replace one Mac with another, disconnect the old Mac and run first-time setup on the new
one. Each reconnect adds a grant to the cash position's history, which is capped at 50.

The steps above keep the same cash position. After a Mac's first sync, its private worker
state pins that portfolio and cash position, and the worker refuses a grant for any other.
`--rotate` can enrol the Mac elsewhere, but it cannot move that pin, so treat moving a Mac
to a different cash position as an owner-reviewed migration.

## Separate accounts

Each user signs into their own FolioBuddy account, uses their own Codex account and
IBKR plugin, and optionally connects their own always-on Mac. Setup never supplies
another user’s device, broker connection, or credentials. “Merlin” is only one
owner’s chosen device name; the default is “My Mac”, and setup preserves an existing
name unless explicitly changed.

The browser mounts a separate query cache for each login session and cancels in-flight
work when that session ends. A late result cannot populate the next user’s cache or
continue an IBKR sync using their token. Before dispatch, requests check the Clerk
token's user and session claims against the starting login. Queued mutations,
retries and recovery reads also retain that starting session. The backend independently enforces owner,
cash anchor, device key and attempt identity; hiding another user’s controls is not
the authorization boundary.

A connector fingerprint is persistently bound to the first approving FolioBuddy
owner across both daily and on-demand setup. Revoking a device or deleting its cash
entry does not free that binding for another account. Conflicting old bindings fail
closed. Transfers require an explicit reviewed ownership migration; there is no
self-service reassignment endpoint.

The fingerprint proves connection continuity, not brokerage ownership. Different
people must use separate macOS profiles with their own Codex and IBKR sign-ins.
Someone who controls a profile already signed into another person’s Codex already
has access outside FolioBuddy; this integration does not attest or repair that
external account ownership.

## Authentication and write boundaries

Only public key material is enrolled through the existing Clerk owner session.
The dedicated `/api/v1/ibkr-device/` endpoints accept signed requests for status,
claim, preview, apply, readback, complete and failure. Each request
binds its device, exact HTTP method/path, body hash, audience, timestamp and random
nonce. The server enforces Ed25519, clock freshness, persisted replay protection
and the immutable owner/cash-anchor/connector grant. Production requests use HTTPS,
refuse redirects and never send browser cookies or bearer credentials.

Public enrollment signs that same intended cash reference. Another portfolio
cannot claim it, and the worker checks the locally pinned reference even on its
first run. Existing grants remain visible and revocable if the cash entry later
becomes ineligible for syncing.

Grant authorization and nonce acceptance are rechecked inside the same Serializable
transaction as reconciliation. Soft revocation touches that same grant, preventing
a previously checked signature from bypassing a completed revoke. Only one active
grant and one unfinished attempt are permitted for a cash anchor. Owner-wide active
connections and each anchor's grant history are capped at 50. Enrollment of
a new key cannot erase an unresolved earlier attempt.

The worker cannot call generic position/trade APIs, edit manual cash, add unknown
holdings, repair historical entries or restore checkpoints. The server derives
the owner, anchor and `kind: sync` from the grant, not the request body. Every
operation rechecks the anchor's ownership and IBKR status. The pinned connector
fingerprint identifies the connector/link, not an IBKR account number; exact
contract, exchange, native-currency and holding checks still determine a safe match.

## Financial validation and private evidence

The worker reuses the existing fixed broker-read client, capture normalizer and
audit checks. It reads positions, balances and account summary twice within three
minutes and records actual receipt timestamps. Recent unambiguous executions are
required to close a missing holding. It checks native stability, complete currency
and securities totals, supported identities and unchanged app records. The latest
BASE cash is authoritative, with the existing bounded FX timing allowance described
in the [cash runbook](2026-09-30-ibkr-cash-sync.md).

The server persists a preview attempt bound to its exact source, before/after
checkpoint and state hash. The worker checks every row, saves/fsyncs the private
checkpoint and reads it back before sending its checksum to apply. Apply consumes
that attempt once and atomically saves both the reconciliation and its run ID.
Original USD purchase records, native historical entries and all histories remain.

Exact canonical source and checkpoint text is stored alongside the JSON audit
columns. Prisma's JSONB transport can round a floating-point value in its last bit;
rehashing decoded JSON alone can falsely reject the original reviewed checksum.
Exact text preserves that evidence without widening financial tolerances.

A separate request checks current records against the saved checkpoint using
restore-preview semantics. It never restores anything. The worker independently
checks that response and source timestamp, saves the readback, then acknowledges
its checksum. The server checks the records again before recording success.

Trade history covers 90 days, or month-to-date when IBKR rejects the rolling period
with `INVALID_ARGUMENT`. The capture records its start as `executionsFrom`
([details](2026-10-01-ibkr-one-click-sync.md)). A missing holding closes only when that
history covers its prior sync.

Evidence is under `.local/ibkr-sync/YYYY-MM-DD/worker-<id>/`, outside Git. It includes
original receipts, executions, capture, reviewed checkpoint, apply receipt,
independent readback and result. Directories are `0700`, files `0600`. Worker keys,
configuration, journal and installed runtime live in `.local/ibkr-worker`.
Never publish these files or put real holdings/account references in PRs or logs.

## Statement costs

IBKR's live average price ignores capital that a company pays back to its shareholders.
The daily Flex statement's cost deducts it. So a sync takes each holding's native average
cost from the saved statement while the holding has not traded since the statement closed.
Otherwise the sync uses the live average. Each sync or restore that changes a cost writes a
`PositionCostChange` note, shown under **Cost Changes** in the position's details.

- **Saving:** each successful Flex read saves its holdings' costs (`BrokerStatementCost`,
  `services/brokers/statementCosts.ts`). The newest 3 reports stay saved. A report for the
  same or an earlier close changes nothing. A report without holdings clears them.
  Disconnecting IBKR Flex deletes them.
- **Rule:** same currency and quantity, a close before the capture, a trade list that
  reaches back to the close, and no trade in that stock since 5 hours and 2 minutes before
  the close. IBKR dates a late Tokyo or Seoul fill on the next trade date, which the
  5 hours cover. The statement cost must also differ from the live average by more than
  0.1%. A smaller gap is rounding, and the sync keeps the live average.
- **Preview equals apply:** the preview reads the newest report and records its close
  (`backup.statementReport`). The apply reads exactly that report. A Flex read during a
  sync therefore cannot make its apply differ from its preview. A failed apply would
  block the worker.
- **Shared rule cases:** `scripts/ibkr-sync-helper/statement-rule-cases.json` holds
  synthetic cases. The server tests and the Mac check tests both run them, so the two
  rules cannot drift apart silently.
- **Opt-in:** the server uses statement costs only when the Mac check asks for them. The
  worker sends `statementCosts: true` with its preview. The browser helper adds
  `statementCosts: true` to its capture reply, and the browser forwards it to preview and
  apply. Older installed workers and helpers do not ask, so they keep the live average.
- **Mac check:** `verifyCheckpoint` (`scripts/ibkr-sync-helper/audit.mjs`) accepts a cost
  other than IBKR's live average only when the checkpoint lists that holding's statement
  (`backup.statements`, all from `backup.statementReport`) and the same rule holds against
  the Mac's own capture. It trusts the server's saved statement value, which came from
  IBKR's Flex service. `scripts/verify-ibkr-device.ts` runs this check on real server
  checkpoints.
- **Limit:** Flex reports keep only the account's last four digits, and the Codex capture
  has no account number. So nothing checks that the Flex report and the live read come
  from the same account. Connect the Flex token of the account the Mac reads.

To update a Mac after the backend deploys, pull `main` in that Mac's FolioBuddy workspace.
Then run `npm run ibkr:worker:setup -- --enable` for the daily worker, or
`npm run ibkr:helper:setup` for the browser helper. Both stage the new runtime. Update the
backend first: an older backend rejects the worker's new preview field. To roll back, roll
back the Macs first, then the backend.

## Failures and recovery

The worker claims the day and takes a durable lock before work. Before sending an
apply request it durably records `applying`. A timeout, crash, incomplete apply
response, failed readback or uncertain completion blocks further automatic writes.
It does not retry an uncertain write or silently restore a checkpoint. A known
failure before applying ends that attempt; the next scheduled date may collect a
new capture. Reusing old data with a new timestamp is prohibited.

The cash panel shows the last contact, broker capture, verified run, exact native
changes and actionable failure. It reports an overdue daily sync after a one-hour
grace period even when the Mac cannot report an outage. Successful runs with unchanged
quantities, native averages and native cash balances are quiet, including FX-only
changes. Private logs retain detailed provider errors; the app shows bounded messages.

For an interrupted or blocked attempt, keep its lock/journal/checkpoints. Inspect
the saved attempt/run ID, exact before/after state, source time and histories with
the owner's authenticated review tools. **Do not delete locks, edit the journal,
rotate/re-enroll a key or clear database attempt state as an automatic repair.**
Rotation is only for [reconnecting](#reconnect-a-disconnected-mac) a Mac after a
deliberate Disconnect, and it leaves any block in place.
Resolving an uncertain result requires an explicit owner-reviewed recovery; there
is deliberately no generic reset or restore action exposed to the device. Disconnecting
the Mac in FolioBuddy stops it while that review happens. The browser's manual checkpoint
review remains available.

## Development and checks

- `scripts/ibkr-sync-worker/`: signed HTTP client, private identity/setup, schedule,
  durable worker and fictional Node tests. No new runtime dependencies.
- `ibkrDeviceAuth.ts` and `ibkrDeviceService.ts`: public enrollment/signature checks,
  scoped grants, replay protection and attempt orchestration.
- `IbkrBackgroundSync.tsx`: owner connection/review/revocation and daily status.
- `npm run test:ibkr-worker`: failure ordering, duplicate dates, interrupted writes,
  private evidence, signature interoperability, installer identity preservation, and
  setup's kept-key hint and printable refusals.
- `packages/backend/scripts/verify-ibkr-device.ts`: real isolated PostgreSQL checks
  for two independent owners, copied enrollment, foreign keys/attempts, listing and
  revocation isolation, a refused revoked key and a rotated reconnect, replay,
  financial atomicity and immutable histories.
- `npm run sandbox`: fictional app only; `IBKR_DEVICE_AUDIENCE` is automatically set
  to its explicit loopback API. Production refuses non-production audiences.
  Never connect real broker holdings to the fictional portfolio. Use injected
  fictional broker responses for the worker end-to-end rehearsal.

The mocked demo models owner connection/revocation but never starts a worker.
Production activation and its verification must be recorded separately from test
results or merging the implementation.
