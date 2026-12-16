# One-click IBKR sync on a Mac

> **Status (2026-12-16, v1.77.0):** the **Sync IBKR** button is gone. IBKR Flex now syncs once a day on the server ([daily automatic sync](../plans/2026-12-01-read-only-broker-connectors.md#daily-automatic-sync-built-2026-12-16)). The Mac path below is the backup. Settings names it **IBKR Mac Sync**. Turn off its daily schedule with `npm run ibkr:worker:remove` (Phase 4 step 1 of that plan). Steps below that say "press Sync IBKR" no longer apply.

**Sync IBKR** replaces the chat handoff. After one-time setup, clicking it reads
IBKR, checks the capture, saves a private checkpoint, applies the reviewed values,
and independently verifies the saved records. Keep the Mac awake and FolioBuddy
open until the result appears. There is no chat prompt, Send step or model turn.

The helper reuses the existing Interactive Brokers plugin through Codex's documented
[app-server API](https://learn.chatgpt.com/docs/app-server). It does not introduce a
separate IBKR gateway login. An expired Codex or IBKR connection still needs the
owner to reconnect it; the helper never signs in, extracts credentials, grants
permissions or approves a broker action.

## Historical trade request compatibility

Some IBKR connections reject rolling trade periods with `INVALID_ARGUMENT`, although the connector advertises them. Positions, cash, and summary reads can still work. The helper first requests `DAYS_90`. Only that exact argument error triggers a `MONTH_TO_DATE` request. It saves both receipts and records the UTC month boundary as `executionsFrom` in the capture.

The backend and private checkpoint verifier refuse to close a missing holding if its prior sync predates that boundary. Present holdings and cash can still reconcile. A failed fallback stops before apply. Authentication errors and other failures do not trigger this fallback. The helper rejects a month change during the fallback request.

Deploy the backend coverage check before updating installed helper or worker runtimes. Preserve pairing state, pending guards, and private checkpoints during an update. The ordinary helper setup command resets pairing, so do not run it merely to refresh these runtime files.

## One-time setup

Prerequisites: macOS, Node 20+, the FolioBuddy workspace, and Codex with its existing
IBKR plugin connected. First deploy the frontend containing this control. Then,
from the workspace root, run:

```sh
npm run ibkr:helper:setup
```

This installs an owner LaunchAgent, copies the helper runtime to the ignored
`.local/ibkr-helper/runtime`, and opens a private local page with a setup code.
Open FolioBuddy's owned IBKR section, choose **Sync IBKR**, and enter that code in
**Connect This Mac Once**. The code expires after ten minutes and five invalid
attempts. **Connect and Sync** pairs the browser and starts its first sync.

If Chrome asks to allow FolioBuddy access to the local network, the owner must
approve that one-time browser permission. Do not bypass a browser warning. This
app uses this permission to reach its helper at `127.0.0.1:47683`; the helper binds
to loopback and checks the exact FolioBuddy Origin and Host itself.

The pairing binds the signed-in FolioBuddy owner, one owned IBKR cash anchor and
one Codex connector link. The browser stores its random helper token under that
owner and anchor; the helper stores only its hash. The token alone cannot request
broker data. Before every helper action, the helper supplies a random challenge
and the signed-in browser obtains a 60-second, one-use permit from FolioBuddy.
The helper consumes that permit through the fixed backend destination and checks
owner, anchor, connector, operation and job against its own challenge. It never
receives Clerk or broker credentials. Permissions are verified again at consumption.

Use your own Codex and IBKR sign-ins on your own macOS profile. A connector link
already approved by another FolioBuddy account cannot be rebound automatically.
See the [account boundary](2026-10-02-ibkr-merlin-background-sync.md#separate-accounts).

**Protocol 2 upgrade:** rerun `npm run ibkr:helper:setup` once and reconnect the
browser. Older unbound pairings are rejected. This does not require daily IBKR
sign-in or granting a broader broker permission. Deploy the backend permit endpoints
before the frontend; the updated helper requires them before broker reads.

The LaunchAgent starts at login. Re-running setup refreshes the installed runtime
and replaces the pairing, so connect the browser again. Other Macs and browser
profiles each need setup for direct sync. From a phone, **Sync IBKR** uses the
[connected Mac worker](2026-10-02-ibkr-merlin-background-sync.md#on-demand-sync-from-a-phone).
To remove the local helper from login items and stop it:

```sh
npm run ibkr:helper:remove
```

Removal retains private backups. **IBKR sync options → Disconnect This Browser**
forgets that browser's local token; it does not change the IBKR connection.

## Data flow and fail-closed behavior

With a paired browser, **Sync IBKR** starts immediately. The app toast stays
visible across pages during the sync. The result dismisses automatically like
other notifications. Open **Sync Details** for the capture time and verified changes.

1. The signed-in browser freshly verifies the owned IBKR USD cash anchor. Each
   helper operation requires a fresh owner-bound permit. Switching accounts or
   signing out aborts the workflow; late results cannot continue under the next login.
2. The helper checks the enabled connector and pinned link identity. It opens an
   ephemeral, read-only Codex context and calls only positions, currency balances,
   account summary and the last 90 days of executions. No AI turn is started.
3. Positions, balances and summary are read twice within three minutes, with a real
   receipt timestamp after each complete sample. Raw receipts and the normalized
   capture are saved privately. Ambiguous execution dates/sides/identities fail.
4. The existing owner-authenticated reconciliation preview checks complete totals,
   stable quantities/native averages/cash, supported identities and closing-sale
   evidence. The helper checks the exact capture, preview hash, every holding and
   currency balance, owner scope, original USD ledger and unchanged history hashes.
   A capture older than any saved sync or cash-edit timestamp is rejected, including
   a newer sync saved by another Mac between collection and preview.
   IBKR can include closed contracts with zero shares and zero market value in
   both reads. Keep these rows in the private capture. Treat them as absent
   holdings when planning and verifying changes. Complete closing-sale evidence
   is still required to close a saved holding, and its saved cost basis is retained.
   Update the backend and the installed helper or worker checkpoint verifier to
   support these captures. The helper refresh must preserve the existing pairing
   and pending checkpoints.
5. The helper writes the checkpoint with mode 0600, fsyncs it and reads it back.
   It also durably saves `pending-sync.json` before allowing apply. Logout, connection
   loss or a helper restart preserves this guard; an uncertain result blocks another
   capture until reviewed. Only verified completion or an explicit pre-apply finish
   clears it. Never automatically remove a guard to make a retry possible.
   Directories are 0700. Only after that succeeds can the browser apply the same
   preview state through the existing Serializable reconciliation transaction.
6. A separate request to the existing **restore preview** checks current records
   against the saved run's entire financial checkpoint and history hashes. Its
   returned `before` is the original checkpoint; `after` is the saved result.
   The helper verifies both and the exact source time. **No restore is applied.**
7. Only this successful readback produces **IBKR synced and verified**. Refresh
   errors, partial responses, changed records, missing access, unknown holdings,
   missing closing evidence and checkpoint/readback mismatches stop the run.
   An interrupted apply is reported as unverified, never silently retried or undone.
   Disconnecting during collection cancels the broker client; a late response cannot
   strand an active capture and block retries. Results use the checkpoint's actual
   before/after values, including currencies no longer reported by the broker.

Broker endpoints can return an updated BASE cash aggregate alongside older
currency exchange rates. The latest reported BASE is the saved cash total; native
balances and quoted FX are retained unchanged. Small conversion differences do
not block the sync. The backend applies the bounded foreign-currency FX allowance
in the [cash runbook](2026-09-30-ibkr-cash-sync.md), retaining all structural and
native-amount checks. If a discrepancy exceeds that allowance, the browser can
end the rejected job, wait ten seconds and request a completely new two-sample
capture, up to three captures per click. This applies only to the exact currency
cash/BASE and cash-summary disagreement errors from a read-only preview.

Each attempt retains its own original receipts and source timestamps. A retry
requires a new job and strictly later receipt times, the same native quantities,
averages, cash and identities across all samples, and unchanged owned app financial
records before and after a retry preview. Quote refreshes do not count as edits.
The UI explains that it is waiting for currency totals to settle. A
continuing mismatch stops visibly after the third capture. No access, checkpoint,
apply or independent readback error is retried; uncertain writes always stop.
Never alter source totals or invent exchange rates. Manual imports and daily
agent runs use the same FX-aware validation and stop on a validation error.

The FX recovery itself is browser-side. Account isolation additionally requires the
protocol 2 helper upgrade described above. Reload FolioBuddy after deployment. Regression tests cover fresh-read
recovery, exhaustion, changed native/app records, stale/reused captures, failed job
closure and the prohibition on retrying an apply.

Daily agent sync remains governed by
[the original runbook](2026-09-30-ibkr-cash-sync.md). This button does not alter its
schedule. Both paths preserve the repaired historical native ledger and original
USD records. IBKR tools expose connection metadata, not a brokerage account number;
the helper pins the explicitly paired connector link and existing app holdings.
Changing the connector requires pairing again. New/unsupported holdings still need
an explicit app identity before the complete account sync can proceed.

The optional [daily Mac worker](2026-10-02-ibkr-merlin-background-sync.md) has its
own explicit, revocable app permission and separate installer. Its browser-free
schedule does not replace this Mac's pairing or change this button's behavior.

Audits live at `.local/ibkr-sync/YYYY-MM-DD/button-<id>/`, outside Git. They include
both source samples, executions, capture, review, checkpoint, independent readback
and result. An incomplete run records that status without claiming success. The
source capture is never re-timestamped to make it appear fresh.

## Development and verification

- `scripts/ibkr-sync-helper/`: fixed RPC client, source parser, audit checks, HTTP
  service, one-time installer and fictional tests. Node built-ins only.
- `ibkrDirectSync.ts`: owner-session orchestration and shared in-flight status.
- `IbkrSyncButton.tsx`: one-time pairing, progress toast and Sync Details.
- Owner-only `/ibkr/helper-permits` issues hashed, expiring permits; the narrowly
  scoped `/ibkr-helper/consume` endpoint consumes them atomically. A shared connector
  ownership binding persists across revocation. No agent-key or broker writes.
- `npm run test:ibkr-helper` covers source failures, ambiguous executions,
  ownership/ledger/history guards, readable private files, Host/Origin/token checks,
  connection changes, single-flight and checkpoint-before-verify ordering.
- Frontend tests cover owner-first ordering, backup-before-apply, independent
  readback, missing access, uncertain outcomes and duplicate entry points. Login
  switch cases cover delayed token getters, queued/offline/retrying mutations,
  observer option changes and stale recovery reads. The completion button closes
  even if a background refresh changes the displayed source timestamp.
- Use the real `npm run sandbox` app for full reconciliation. Its own helper port
  is 47684 and separate state directory is `.local/ibkr-helper-sandbox`. Never pair
  the real IBKR connection to fictional sandbox holdings. A test helper with
  explicitly fictional responses is the appropriate end-to-end fixture.

The documented app-server interface includes experimental methods. Unsupported
CLI versions fail with a connection error, rather than extracting credentials or
falling back to a generic command runner. Recheck direct tool capability when
upgrading Codex. The initial capability check used CLI 0.159.2.
