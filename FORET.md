# FOR[ET].md - FolioBuddy

## Broker sync without a button (16 December 2026)

The owner removed **Sync IBKR** and **Sync Tiger**. Now FolioBuddy reads each connected broker once a day by itself, at 9pm Singapore time unless the owner picks another hour in Settings. The hard part is not the schedule. It is deciding what a program may save when no one is watching.

Think of a bookkeeper who matches the bank statement while you sleep. A deposit that matches an invoice is routine. A new account, a missing account or a balance that no invoice explains waits on your desk. So a daily run saves a change only when every changed holding was linked by an earlier sync, stays open, and moves by exactly the net of the broker's own trades since its last sync. Costs and cash on those holdings are routine, because they come straight from the broker. Anything else saves nothing and leaves a notice on that broker group in Portfolio. The notice opens the same review the old button opened. `autoSyncPolicy.ts` holds that rule, and it reads only the preview the reconcile already built. It never does its own money math, so the reviewed path and the automatic path cannot drift apart.

Two servers can run the same hourly tick. A claim row keyed by user, broker and local date makes the second one fail on the unique index, the same trick that keeps daily snapshots single. The claim also means a run that crashes halfway does not retry that day. That is the safer side: a half-done money write should get a human look, not a silent second try.

The Mac sync still exists as a backup, and its daily worker still runs until the owner turns it off. Two writers on the same rows is the risk. A Flex report describes yesterday's New York close, so it counts as stale when any IBKR row changed after that close minus 5 hours (the margin for late Asian fills). The Mac's own stale check protects newer Flex saves. Each side refuses to overwrite a newer read from the other.

Lessons:

- Automate the boring case and stop on the rest. "Saves nothing and asks" is the default for anything a rule does not name.
- Reuse the reviewed path. The automatic run calls the same preview, apply, checkpoint and verify steps the review dialog calls.
- Put the once-a-day guarantee in the database. An in-memory flag does not survive a restart or a second server.

## Statement costs, and the check that almost stopped them (3 December 2026)

The first Flex comparison flagged one Oslo holding: Flex said its average cost was about 4% lower than the live read did. Both were right. The company had paid part of its distribution as a repayment of capital, the shareholders' own money coming back. IBKR's statement subtracts that from the cost. The live average price never does. Think of buying a bicycle for $100 and getting $4 back from the shop: you paid $96, but the receipt still says $100.

The owner chose the statement's number, and wanted a note every time a holding's cost changes. The catch is timing. The statement is a day old. If you bought more shares this morning, yesterday's statement has the wrong share count. So a sync uses the statement only while the holding has not traded since the statement closed. Otherwise it keeps the live average until the next statement covers the trade. Each change leaves a note under **Cost Changes** in the position's details.

The sandbox run looked perfect. Then, before committing, a reread of the Mac worker showed its own check: before any write, the Mac compares the server's plan with its own IBKR read, and it required every cost to equal IBKR's live average exactly. Every sync with a statement cost would have failed, every day. The sandbox test called the server directly, so it never ran the Mac's check. Now the Mac accepts a statement cost only when the plan lists the statement and the Mac's own read confirms the rule (same quantity, no trade since the close). `verify-ibkr-device.ts` now runs the Mac's check on real server plans, so the two sides cannot drift apart silently.

The same reread found a race. The worker previews, then applies, seconds apart. A Flex read saving a new statement in between would make the apply compute a different plan, and a failed apply blocks the worker until the owner reviews it. Now the preview records which report it read, and the apply reads exactly that one. The newest three reports stay saved, so the pinned report is still there seconds later. A statement that arrives mid-sync waits for the next sync.

A review then found two smaller traps. Flex and the live API round costs differently, so a cost a hair away from the live average would flip back and forth each day and fill the notes with noise. The sync now keeps the live average unless the statement differs by more than 0.1%. And the trade list only has to reach the statement's close, not 5 hours before it. On the first day of a month, the shorter trade list would otherwise have switched every holding back to the live average for one day. A shared file of cases now runs in both the server tests and the Mac tests.

Lessons:

- When two programs check each other, test them together. A test of one side alone can pass while the pair fails.
- Opt in at the edge. The server uses statement costs only when the Mac says it can verify them, so an old Mac keeps working until it is updated.
- When a preview and an apply read the same moving data, pin what the preview read. A time filter only narrows the race.

## Comparing two reads taken hours apart (2 December 2026)

Before Flex replaces the Codex sync, it has to prove it reads the same account the same way. So every day FolioBuddy now fetches a Flex report and compares it with the Mac's Codex sync, without applying either. Three reports in a row with no unexplained difference pass the check.

The tricky part is time. The Codex sync reads live at 6am Singapore time. The Flex report describes the account at 23:59:59 New York time, which is about 1pm the next afternoon in Singapore. Anything traded in between makes the two reads disagree, and that disagreement is correct. Think of two photos of a shop shelf taken hours apart: a missing box is only a problem if no sale explains it. So the comparison looks for the sales receipts that only one photo's pile contains. Each read lists its own trades, and every holding difference must be accounted for by the trades only one read lists. A difference those trades account for is "explained". Trades that should have changed a holding that stayed the same are flagged too, and so are trades in a stock that neither read holds.

The first version replayed trades by clock time between the two reads instead. A review caught two ways that went wrong. A Tokyo trade at 9:30am on 2 December is 7:30pm on 1 December in New York, before the Flex close, yet IBKR files it under 2 December, so the 1 December report rightly leaves it out. And a trade in a stock neither read listed was never checked at all, which could have passed a report that dropped a holding. Comparing the two trade lists directly fixes both, and it does not care which read came first.

Two smaller lessons:

- Cash is compared per currency, never in USD. The two reads convert at different FX rates, so a USD total would differ even when every balance agrees.
- The report's date has to be read in New York. Formatted in Singapore, the 23:59:59 close lands on the next day, and every report would look one day late.

## A Settings form for the IBKR Flex token (2 December 2026)

The Flex credential routes shipped without a screen, so the only way to save a token was a script in the browser console. Settings now has an **IBKR Flex Connection** section: paste the token, query ID and expiry, then FolioBuddy saves it and runs one check. It does not change the portfolio yet.

The lesson came from checking the browser's memory, not the screen. After a save, the form was gone and the page held no token. But TanStack Query keeps each mutation, with the exact variables you passed it, in its cache for 5 minutes after the last component lets go of it. So the token sat in memory long after the form unmounted. `reset()` alone does not remove it. `gcTime: 0` on that one mutation does, and a test now fails if the token is still cached. Any form that sends a secret through `useMutation` needs the same treatment.

A smaller one: the "Checking…" poll stopped while the browser pane was hidden. That is TanStack's default (`refetchIntervalInBackground: false`). Its interval keeps running and fetches again once the tab is visible, so a check cannot get stuck. Read the library source before calling something a bug.

## Tiger reads become broker snapshots (2 December 2026)

Phase 3 of the read-only broker plan starts with a Tiger connector. It takes a read-only OAuth2 access token, reads the account through Tiger's gateway and returns the shared `BrokerSnapshot`. Like the Flex connector, it is not wired to a route or schedule yet. The decisions live in the Phase 3 section of `docs/plans/2026-12-01-read-only-broker-connectors.md`.

The quiet trap was the order ids. Tiger's global order id is a 17-digit number, and JavaScript numbers lose whole digits above 2^53 (about 9 × 10^15). `JSON.parse` would turn two different orders into the same id without any error. The connector quotes bare `"id"` numbers before parsing, so they stay text. Any API that hands out big numeric ids deserves the same suspicion.

Two smaller lessons. To refuse a token that can trade, the connector does not look for the one bad scope. It requires every scope to look like `api.<name>:read`, so a write scope Tiger adds next year is refused too. Allowlists age better than denylists. And Tiger's data is live, not an end-of-day report, so the connector reads positions twice around the cash read and refuses the sync if they differ. That is the same trick the Codex IBKR path uses: two matching reads prove nothing moved in between.

Codex review caught a blind spot in the first draft. It detected options and funds only through a total: stock values had to add up to the account's position value. But Tiger keeps signs in that total, so a long and a short option of equal value cancel out and the sum still matches. The fix reads each non-stock class directly and refuses any open row. A total is a good second check, but it cannot prove that something is absent.

This connector was built from Tiger's docs and the Phase 0 field names, without a real reply. So every unexpected shape fails closed, and checking a real reply is a listed step before it goes live.

## IBKR Flex reports become broker snapshots (2 December 2026)

Phase 2 of the read-only broker plan starts with a connector that downloads an IBKR Activity Flex report and turns it into the shared `BrokerSnapshot`. It is not wired to any route or schedule yet. The decisions live in `docs/plans/2026-12-01-read-only-broker-connectors.md`.

The useful surprise came from looking at the real report's shape before writing the mapper. Flex writes some tickers with a Yahoo-style exchange suffix already attached (`7203.T`) and others bare. The Codex path always appends the suffix, so copying its logic would have produced `7203.T.T`. Worse, reconciliation matches executions by the bare code, so a suffixed trade symbol would never count as closing-sale evidence. The lesson: read the data's shape (names and formats, never values) before you trust a field map, even one you wrote yourself.

Two smaller lessons. A daily report is a picture of yesterday's close, so its `readStartedAt` is that close, not the moment we fetched it. Otherwise an older report could overwrite a newer sync. And the Flex token rides in the URL, so every error is fixed text with no `cause`. The test plants the token in fetch errors, error pages and IBKR's own replies, and it failed when a leak was put back on purpose. A secrecy test is only worth having once you have seen it catch something.

## Portfolio chart labels its own markers (28 November 2026)

The Portfolio Value chart used a legend row below the plot. Readers had to match small dots to that row, the tooltip's long definitions covered the line, and the MDD marker hid under the Live marker when both fell on today. We prototyped three directions (direct labels, a shaded drawdown span, and a docked readout) behind a picker and chose direct labels.

Each marker now carries its name and number on the plot ("YTD ATH $4.66M", "MDD -35.65%"). The lesson: a legend is a lookup table, and a lookup costs a round trip for the eye. With four or fewer series, label the marks themselves. When marks share a point, stack the labels and move them away from the end value instead of letting them overlap. The full definitions now live in the `?` beside the title, so the hover tooltip stays one line per event and the line stays visible.

The first version placed each point's labels on their own, and an interface review caught the flaw: a worst day one day before the drawdown low printed both labels on top of each other. Label placement is a group decision. `layoutMilestoneLabels()` now sees every label at once, using the plotted points Recharts hands to `<Customized>`, and moves any label that would collide or leave the plot.

Once live, a second flaw showed: labels avoided each other but not the line. A drawdown label centred below its marker sat right where the line kept falling. Now the line is an obstacle too. The trap was the curve: Recharts draws `type="monotone"`, which bows away from the straight path between points. A straight-line check passes on dense YTD data and fails on a sparse 1W chart. So `traceMonotoneLine()` re-traces the curve with the same tangents d3 uses, and the tests read Recharts' own SVG path back to prove no label crosses it. Lesson: when you check against something drawn, check against what is drawn, not a simpler shape you hope is close.

## Editing notes on timestamped trades (25 November 2026)

Trade date inputs display UTC calendar days. The editor omits unchanged dates from updates so the backend keeps the full timestamps. When a user clears an existing note, the editor sends an empty string so the backend saves the change.

## Clerk startup recovery (24 November 2026)

Production builds serve the pinned Clerk browser script and its lazy UI chunks from FolioBuddy. Clerk still uses its existing Frontend API to sign in and refresh sessions. If Clerk reports a startup failure, signed-out visitors and returning users get a reload screen.

## Portfolio group order follows the account (22 November 2026)

Each user and grouping has its own database row. A save for one grouping leaves the others alone. Browser orders import only into missing rows. The first saved account order wins over later imports. Open Portfolio tabs refresh from the existing user-scoped socket, and focus and reconnect refresh the order too.

## Custom Portfolio group order (22 November 2026)

Reorder groups opens a compact list. Drag handles and move buttons reorder storage types, equity brokers or equity types. Save applies the order without moving or collapsing positions during the drag. Unknown groups follow the default sort, and saved groups retain their slots while empty.

iOS Simulator showed a Back scroll bug. WebKit tried to restore Portfolio's scroll while Settings was still mounted, so the shorter page clipped the offset. AppShell now remembers each signed-in history entry's scroll offset and restores it when the destination commits.

## Mobile menus, navigation and Portfolio scrolling (22 November 2026)

Radix dropdowns opened on touch contact, so starting a swipe on a row menu locked the page. The shared trigger now opens on a completed tap. Menus use the available viewport height and scroll when needed.

React Router uses a transition to keep the current page visible while a route bundle loads. A new path scrolls to the top when it commits. Browser Back and Forward restore the prior position, and drawer focus does not scroll the page.

Portfolio mounts one layout at each breakpoint. In the 120-row sandbox, the phone previously built 480 rows and hid 360. The summary reserves its space before data arrives to keep the holdings below it in place.

## Dismissible IBKR progress and mobile motion (22 November 2026)

Sonner disables swipes and close controls on loading toasts. IBKR progress uses a regular toast with a spinner and no timer. Closing it hides further progress. Completion uses a fresh, timed toast so a progress toast that is leaving cannot remove the result.

The drawer slides from its own edge. Navigation links only show hover styles on devices that can hover. Bottom sheets share the `mobileSheet` dialog variant and move along the vertical axis. Both overlays use Radix presence for exit and the shared reduced-motion rule.

## Release versions in About (17 November 2026)

About used to show a fixed v1.0.0 while production got newer builds. It now reads the root package version and, on Vercel, shows the first seven characters of the build commit. The changelog links to the backfill. Old GitHub deployment statuses filled gaps in Vercel's retained list, and the earliest CLI build had no commit to tag.

## Public landing page browser QA (12 November 2026)

The story link now uses a native fragment, so keyboard focus, deep links, and Back work. The scroll story pins below the header on tall screens and shows all captions in normal flow on short screens. The benchmark legend sits below the plot, where it cannot overlap the value chip.

Cold 3G testing exposed a blank screen while the entry bundle and Clerk loaded. The HTML and React now show the same branded loading status. Removing the manual Recharts chunk also kept the dashboard chart library out of the landing page's initial requests. Check the generated HTML and the browser waterfall to verify where a library actually loads.

## Landing hero: a scrub instead of a still (12 November 2026)

The landing hero was a static dashboard card that tilted toward the pointer. It now plays a short loop: a pointer runs along the net worth line, and the headline reads out each point it passes. It pauses on the max drawdown and rests on the all-time high. It was built with the Stageshow skill. The skill builds the scene in a playground, films it frame by frame, and refuses to pass it until a rehearsal gate finds no spacing, crop or framing faults. An independent review then caught details the gate cannot see, such as a traffic light cut in half on phones and a dot that flashed in the corner as the pointer left.

The lesson came from the data. The first port reused the landing page's series with its texture, and a test comparing the hero with the scroll story failed: the hero said −9.7% where the story says −9.6%. The texture had nudged the trough. The fix samples the year so every control point lands exactly on a sample, then draws those points exactly. Two parts of one page that quote the same number should share one source, and a test should hold them to it.

A review then caught the trap the animation sweep fixed in the old hero (see below): the scrub put the pointer's x into React state on every frame, and the kit runs that update in `flushSync`, so the whole stage re-rendered sixty times a second. Now a small `ScrubMarker` moves the hairline and dot through refs, and state changes only when the readout's day does. Same rule, new place: a per-frame loop writes to the DOM node, not to state.

Testing on the iOS Simulator taught one more thing: a freshly booted simulator drops frames even on an idle page. The first Safari runs showed 49 to 53 fps, and a plausible fix (moving the hairline by `transform` instead of `left`) measured near 60. A baseline with the hero offscreen also dropped 55 to 60 frames, though. Once the simulator warmed up, the unchanged production code measured 60 fps with no misses, so the fix was dropped. Measure the floor before you blame the code, and compare A and B in the same warmed-up session.

The kit is vendored as a small MIT subset under `components/landing/stageshow-kit/`. Prettier ignores it so it stays verbatim, and the hero imports single files from it so the rest of the kit never reaches the bundle.

## Editable reduction percentages (6 November 2026)

The pencil beside the Reduce buttons opens four editable percentages. Save stores them in the user's account, so every position uses the same defaults across devices. The API accepts four distinct whole percentages from 1 to 100. Their entered order stays intact. The existing balance shortcut still fills the exact full quantity, even when 100% is no longer a preset.

Saving waits for the server before changing the buttons. A failed save keeps the draft and previous buttons. Escape cancels the editor and returns focus to its pencil. It does not close the position dialog. Shared preference writes now merge and roll back only their own fields. Pending reads are cancelled before saving and before merging success. Otherwise, a delayed refresh or unrelated save could replace newly saved buttons with old values. Deferred-response tests cover these races.

The new database column defaults to the original four percentages for all users. An older backend leaves the pencil disabled during deployment. The demo mirrors the preference round-trip and resets on refresh.

## Add/Reduce amount presets (6 November 2026)

The amount panel now follows the supplied swap reference. Balance sits above the amount, with a fixed ticker badge beside it. The estimated USD value uses the current quote and respects value privacy. Reduce has 25%, 50%, 75%, and 100% buttons instead of the slider. The balance shortcut and 100% preserve every fractional unit. Add has the same layout without reduction shortcuts.

## Animation sweep: motion only where it means something (2 November 2026)

A full motion pass (remove, then improve, then performance) found that most of the app's animation was already disciplined, but a few pieces moved for the wrong reasons. The worst was invisible in code review: the portfolio chart's "period changed" cue was keyed on the chart's first and last timestamps, and the last point is the live quote. The backend stamps `lastUpdated` with the request time, so every summary refetch (a price push, coming back to the tab, Refresh prices) remounted the whole Recharts chart and replayed the fade. The key now leaves the live point out, and the cue only plays after you change the period or the `$`/`%` lens. The net worth figures had a cousin of the same bug: they counted up from $0 when YTD ATH arrived after the summary, and switching USD to SGD counted from 250,206 to 319,964 as if the portfolio had grown 28%. `useAnimatedNumbers` now shows a value's first arrival, and any currency or investor switch, at once. Only a real change to a figure already on screen ticks.

Two more fixes needed a browser to see. Toggling the theme started 291 color transitions (every button and row with `transition-colors`) while the page background snapped, so old-theme text sat on the new background for 150 ms. `applyTheme()` now switches transitions off until one frame of the new theme has painted, the same trick `next-themes` calls `disableTransitionOnChange`. And every `HelpTooltip` wrapped itself in its own `TooltipProvider`, so moving along the Net Worth rail made each "?" wait 200 ms and fade in again. Radix's "warm window" (after one tooltip closes, the next opens at once) only works inside one provider. Help tooltips now join the app's provider, and only a tooltip that waited out its delay fades in.

Smaller removals: the always-on "ping" rings on the Live and DB status dots (a loop that never ends on something you see all day), the slide and zoom on tooltips, and the open animation on the Cmd+K shortcuts dialog (keyboard actions shouldn't animate). Popups now scale from their trigger with the app's own strong ease-out curve, and reduced motion also stops the skeleton shimmer and the smooth scroll to a highlighted trade. The lesson: the expensive motion bugs hide in keys and data flow, not in easing curves. Ask "what else changes this key?" and "what makes this number move?", then watch it happen in the browser.

A follow-up fixed the one performance cost the sweep found in code. The landing hero's pointer tilt kept its transform in React state, so every animation frame of the tilt re-rendered the whole hero: sparkline, donut and every position row. A test counted 10 renders in 10 frames. `usePointerTilt` now writes the transform straight to the panel's `style` through a ref, and React never hears about it, so moving the pointer across the hero causes no renders at all. Rule of thumb: when a loop runs every frame, write to the DOM node, not to state.

## Perp controls that don't need a Cash section (1 November 2026)

Two gaps the Exposure review confirmed. On desktop the perp setting lived only in the Cash section: "Add Perp" in its header, or the Perp row with its edit and remove buttons. But that section exists only while you own cash or stablecoins, and perps outlive positions (Delete All removes positions, not the setting). So an account of crypto and equities couldn't add perps on desktop, and a perps-only account saw Exposure "-" with no way to change or remove the cause. Phones were fine, because their ⋮ menu always had Add Perp/Edit Perp. Desktop's ⋮ menu now has the same item, and the perp dialog has a Remove button once a value exists, so removing no longer needs the Cash section (or typing 0 on a phone).

The second gap was quieter. Every perp control waited for the setting's `isSuccess`, which a failed background refresh turns false while keeping the data, and the setting refreshes whenever you come back to the tab. One failed refresh greyed out the controls, without a word, until a later refresh worked. Waiting on the latest refresh protected nothing: a save sends the whole value, and a failed save rolls back and says so. Editing now waits only for the first load (`hasLoaded`). When that first load fails the controls do stay disabled, so the page says why ("Couldn't load perp exposure") and offers Try again.

The lesson came from checking the legacy migration before relaxing that gate. React Query records every `setQueryData` as a success, a rollback included. So a save made after a failed refresh, if it also failed, rolled back into a "successful" state. A mount that hadn't tried the migration yet, say after a route change, would then start it and upload the old browser value the person had just tried to replace. A person's own save now ends that mount's migration, and a test fails without that line.

## Keep failed page imports failed during recovery (1 November 2026)

Two Sentry alerts on Portfolio and the public homepage pointed into a bundle named `clerk-BnAS2Ziw.js`. The saved build showed that its `ie` function was actually React's lazy initializer, reading a module's `.default`. In a production Vite fixture, failing a lazy page fetch while holding the reload pending reproduced the same TypeError.

Our stale-chunk recovery handler called `preventDefault()` before asking the browser to reload. Vite takes that cancellation as permission to swallow the import error and resolve with `undefined`. React can render again before navigation completes, then crash while reading the missing module. Recovery now leaves the event uncancelled: the original failed import reaches the error boundary while the reload proceeds. The one-reload-per-minute cap stays in place. Reading `sessionStorage` also happens inside the existing guard, because access to the property itself can throw.

The regression test builds a tiny app with the installed Vite and React, removes its emitted page chunk, and checks that the boundary receives the missing-module error. Chromium also covers a failed fetch, the cooldown, blocked storage and a healthy load. This establishes a local failure mechanism consistent with the alerts; full Sentry event details and production verification are still needed to establish their original fetch failures and whether the fix resolves them in production.

## Exposure waits for its inputs (1 November 2026)

The Dashboard's Exposure tile had the same false zero as the Trades tile: it read 0.0% while positions loaded, kept it if they failed, and left perps out until the perp setting arrived, so a perp-heavy portfolio briefly looked far safer than it was. The Portfolio hero used the same formula with its own fallback ("0%") and its help text forgot the perps. Both now share `calculateExposurePct()`, which stays unknown until positions, the total and the perp setting have all loaded. The tile shows "-" with "Exposure unavailable" for screen readers, the hero shows "-", and a loaded portfolio with nothing exposed reads 0.0% on both. Perps with nothing owned also show "-", because there is no total to divide by; the old 0.0% called a perp-only account safe.

The lesson came from review: "loaded" isn't "the last request worked". The first version waited for the perp setting's `isSuccess`. In React Query v5 a refresh that fails turns `isSuccess` false but keeps the data, and the perp setting refreshes every time you come back to the tab. So one failed refresh would have turned a known Exposure back into "-". The pages now wait for `hasLoaded` (the data exists), which a failed refresh leaves alone. Editing the perp value still waits for a successful load.

## One definition at a time, and no false zero (1 November 2026)

Two small follow-ups from the Trade Analytics work. On an iPhone, tapping a second "?" left the first definition open as well, and on a phone-width hero the two popups could overlap. Radix closes other tooltips only when it opens one itself, but a tap opens a help button through its own state (iOS never focuses a tapped button), and the buttons stop the tap reaching the open tooltip's outside-press listener. Opening a definition now closes whichever one is open.

The Dashboard's Trades tile also showed 0 while the closed-trade count loaded, and kept showing 0 if that request failed, so someone with 44 closed trades could read "0". It now shows "-" until the count arrives, as the style guide asks for any missing value, and screen readers hear "Closed trades not loaded" rather than "dash". A refresh that fails keeps the last count.

## Trade Analytics for every input (1 November 2026)

The Trade Journal's analytics card worked best with a mouse. Its definitions sat in hover-only tooltips, so a keyboard or a phone could never open them. Each term now has the app's "?" help button instead ("Help: Win Rate"). Screen readers heard the saved section IDs ("Reorder byDirection section"); handles now name the section ("Reorder Win Rate section"), and drag announcements add its position ("Win Rate section moved to position 3 of 5"). The arrow keys also stalled after one step when the tall Key Metrics section was picked up on a phone, so Up and Down now step one whole section at a time. On narrow phones the collapsed summary ran into the card title, so phones now stack the P&L over the win rate and leave the trade count to the subtitle above. Counts also learned the singular: "1 trade", "1 win", "1 loss", "1 closed trade", and the Delete All dialogs now ask to "delete 1 trade?" instead of "delete all 1 trades?".

The lesson: test the tap, not the click. The shared help button never opened on a first tap in Android Chrome. Chrome focuses a tapped button after the finger lifts, Radix opens the tooltip on that focus, and the button's own click then flipped it closed again. A click now decides from the state when the press began: a tap toggles, a mouse or pen click keeps the definition open (either may have hovered it open already), and Enter still toggles. dnd-kit has a similar trap: it reports a section over itself as soon as it is picked up, which would replace "Picked up…" before anyone heard it.

## Words and style review: reconnecting a Mac (1 November 2026)

Reading the daily IBKR sync wording turned up two problems. First, a disconnected Mac couldn't come back. Disconnect keeps the revoked grant as history, and authorisation refuses any device ID or key it has seen before. That's the point: a revoked key stays revoked. But rerunning setup on the same Mac signs its old key again, so the owner got "An active or previously authorised device already uses this anchor or key". Nothing said that setup has a `--rotate` flag. Authorisation itself is unchanged. The connect panel now says to add `--rotate` when reconnecting, the server's refusal says what to do, and the runbook has a "Reconnect a disconnected Mac" section. That section covers what rotation keeps and why it never clears a blocked run. The Postgres verification pins the refusal and its guidance.

The owner then approved two changes to setup's output. When setup keeps a Mac's key, it says so and prints the same command with `--rotate`. When setup stops, it prints the reason if that reason is one of its fixed refusals; anything that could carry a path or Codex output keeps the generic line. A test fails if a printable refusal is reworded where it's thrown. Printing the refusals exposed one bad piece of advice. The guard that told owners to revoke and rotate would strand a Mac moved to another server or cash position, because the worker's private state pins its portfolio and cash position. It now says rotation fixes only an IBKR connection change.

Second, a Disconnect that failed offline showed the browser's raw "Failed to fetch". The fallback text could never appear, because the API client always throws an `Error`. Disconnect in Portfolio and Settings, and Authorise, now name the action and the Mac ("Couldn't disconnect Merlin"), then the cause from `failureDescription()`: the server's reason, or "Check your connection and try again."

The lessons: `e instanceof Error ? e.message : fallback` looks careful, but when every rejection is an `Error` the fallback never runs and people read whatever the browser said. A refusal that protects something still needs to name the way forward. And showing messages nobody could read is also a review of them: advice that has never been seen has never been tested.

## Words and style review: the open questions (1 November 2026)

Nine questions stayed open after the review's eight PRs, and the owner settled each one on 1 November. OPEN and CLOSED stay in capitals, like LONG and SHORT, because they are the stored values. LONG and SHORT are a trade's Direction, as the form and exports already said; only the trades table said Side. A trade is open or closed, so the Dashboard help no longer says "completed". The crowned investor is the Primary owner on desktop too. The IBKR daily sync says Disconnect from the button to the toast, instead of switching to "Stop Daily Sync" halfway. The collapsed Trade Analytics card reads "64% win rate", like the subtitle above it. Empty searches say "No matching" plus what the box searches. Import recovery points people at their saved positions, and a saved location's pencil says Rename, like the button under the field. The design-system previews caught up too: their labels and buttons use Title Case, and their dates put the day first.

The lesson: measure before trading words for space. Measured with the app's own font, "WR" saved a row only on the largest phones with a small P&L. Spelling it out costs little, and a non-breaking space keeps "win rate" on one line.

## Words and style review (31 October 2026)

We read the product's visible text against four questions. Does each thing have one name? Are spelling and punctuation consistent? Does feedback say what happened? Are numbers, dates and units written one way? That covered the app, API messages, exports and the Mac helper. The answers became rules in the style guide's Content fundamentals (`scripts/design-system/content/README.md`), shipped with the fixes in eight small PRs.

Wrong facts came first. Risk : Reward graded 1 : 1.5 as "Below 1:1", and Settings still called FolioBuddy a crypto tracker. Failed saves now name the action, such as "Couldn't delete trade", instead of "Action failed" plus "Failed to fetch". Each `useMutation` sets `meta.failureTitle`, or `showsOwnError` when its form already shows the error. Delete, Remove and Cancel now match what happens to the data, and each page has one name in the sidebar, shortcuts, header and tab. Dates are day first ("5 Sept 2026") and times use the 12-hour clock ("2:05pm"). The app writes UK English with -ise spelling, straight quotes, spaced em dashes and "…", and puts headings, labels, tabs and actions in Title Case.

The lessons:

- Words have consumers. Tests that find controls by name broke on every casing change, which helped: they showed where the old words lived. Runbooks quote button names in bold, CSV headers end up in people's spreadsheets, and `ibkrCaptureRetry.ts` matches two server messages exactly, so those two stayed as they were. Search beyond `src/` before changing a string.
- Visible text and code names are separate layers. `realizedPnL`, the `'authorized'` status value and enrollment identifiers kept their spelling; only the words a person reads changed.
- Let the formatter settle small questions. With en-GB, the browser writes September as "Sept", so the app does too.

## History live row follows the snapshot schedule (31 October 2026)

The History page shows a "PENDING" live row until the day's automatic snapshot runs.
That row kept the old fixed rule after snapshot times became per-user in August.
It asked two questions in Singapore time: is it before 5 AM, and is there a snapshot
on today's Singapore date? For someone on 8 AM New York, the live row showed from
midday to late afternoon, after their snapshot had run. It never showed in the early
morning, while their snapshot was still due.

The live row now uses the person's saved hour and timezone. It uses 5 AM Singapore
while preferences load or fail. `components/history/snapshotTiming.ts` finds today's
snapshot time with the rule from the scheduler's `scheduledSnapshotAt()`: the first
15-minute step of the local day at or after the chosen hour. So a skipped DST hour runs
at the first valid time after the jump, and a repeated hour runs at its first occurrence.
"Today" is the calendar date in the chosen timezone. A one-off parity run compared the
two implementations around every 2026 DST change in 14 timezones. It found no differences.
The row's text already names the same time, from the October wording review.

The lesson: when a server rule becomes per-user, search the frontend for copies of the
old constant. A small UI hint can hide a whole schedule. Change `snapshotTiming.ts`
whenever the rule in `lib/snapshotSchedule.ts` changes.

## Reload recovery and current cash FX (29 October 2026)

Pending imports now survive a full reload in the same tab and sign-in session.
The browser saves the original payload and request ID before dispatch. Resume
requires a click and replays that identity. Unknown outcomes lock editing. A
confirmed partial result saves a correction draft and seals the original batch
atomically. Logout removes recovery data even if Import was not reopened after reload.

Manual USD, SGD and GBP cash now follow validated current FX. Existing cash
reads are corrected immediately. FX refresh updates stored quotes and current
values together. Native units and recorded USD basis stay intact. Same-currency
funding and proceeds use native amounts, so SGD400 stays SGD400 after FX moves.
Snapshots capture one stored FX view. Fresh fallback quotes retain their source dates.

The real isolated PostgreSQL checks cover response loss followed by reload,
partial correction recovery, exact funding and cancellation, FX rollback, and
cash imports and snapshots with one database connection. The [cash FX runbook](docs/solutions/2026-10-29-fiat-cash-fx.md)
and [import runbook](docs/solutions/2026-10-29-position-import-retries.md) define the changed contracts and limits.

## Five-perspective journey QA (29 October 2026)

The audit followed complete journeys with separate synthetic users and real APIs.
It found that a rapid second submit could log a trade twice. A synchronous guard
now protects create and edit, while failed saves retain input and show inline feedback.

The import UI now keeps uncertain attempts through dialog closure. Partial results
offer a safe retry or an editor containing only failed rows. A late response from
an old dialog cannot release another dialog's retry identity. Explicit acknowledgement
finishes a successful attempt, so a later identical import can still be intentional.
If a retry loses its response, earlier failed rows remain locked until the same
batch confirms its latest outcome. Otherwise a stale failed-row editor could create duplicates.

The smaller fixes remove false ownership badges, clarify performer empty states,
restore the mobile custody heading, and enlarge the investor touch target.
Derived cost fields are readable without rounding the saved input. Sign-in uses
FolioBuddy's name, and the one-holding header uses the singular label.

The [journey report](docs/qa/2026-10-29-journey-qa.md) records reproductions, checks,
rejected observations, and untested surfaces. Frozen fiat-cash FX, USD trade rows,
and snapshot-only benchmark returns remain the existing product contracts.

## Position import retries (29 October 2026)

The browser can lose a reply after the database saves an import. A second click
used to create another holding. Imports can now carry a request ID. The backend
uses it to retain each row's identity in its existing primary key, without a schema migration.

The identity includes the user, batch contents, and row index. Retries keep saved
rows. Different batches and intentional repeated rows still work. Real PostgreSQL
checks covered concurrent requests, user isolation, payload conflicts, and replay
through a fresh API process.

The row is also its receipt, so deletion removes that protection. Client rollout
must follow the backend capability check. The [retry runbook](docs/solutions/2026-10-29-position-import-retries.md)
records the protocol, rollout order, and remaining limits.

## Consistent position forms (29 October 2026)

Add New, Edit Totals, and Add/Reduce now share the same amount panel, asset summary, and cost fields.
The large quantity and ticker keep their place across modes. Existing holdings show their current quantity inside the amount panel.
Only Reduce adds Max and the percentage slider. Add accepts amounts above the current holding without applying Reduce's balance limit.
The shared cost fields retain native currencies, calculated values, and optional sale proceeds. Asset selection and Change still use the existing identity checks.

## Reduce amount panel (28 October 2026)

The Reduce Quantity field now contains the balance, Max action, and a percentage slider in one panel.
The amount stays prominent beside its ticker. Slider stops mark quarters of the holding, and keyboard controls adjust the selection.
Typing an amount updates the slider. Max and the 100% endpoint preserve the complete balance, including fractional units.

## Reduce the full position (28 October 2026, updated 12 November)

Reduce mode now makes the available balance clickable. `Reduce max` fills the quantity field with the complete held amount.
The display still follows quantity privacy and normal decimal formatting. The input keeps full precision, including small token balances.
The existing preview shows the resulting zero balance. The user still submits the reduction with `Reduce Position`.
The rubbish-bin icon now opens the same form with the exact balance filled in. This lets the user enter sale proceeds and choose a cash destination before submitting.

## Portfolio drawdown summary (28 October 2026)

The live drawdown metric now reads `Current ATH DD` on Dashboard and Portfolio.
Portfolio also shows MDD directly after YTD Start, with its recorded trough date.
Both pages use the same YTD drawdown calculation. The mobile summary keeps YTD Start and MDD together.
The desktop statistics row scrolls on narrow screens so labels remain readable.

## Consistent chart milestone markers (28 October 2026)

Portfolio chart milestones now use one circle shape in the legend and plot.
Theme-aware colours distinguish ATH, MDD, daily MDD, and Live. Labels and explanations still identify each event.
The matching point keeps its coloured highlight ring on hover, keyboard focus, and tap.

## Design system artifact (26 October 2026)

FolioBuddy now has a design system on claude.ai, extracted from the code: tokens, a brand book, and the 26 shared components as live previews.
`npm run design-system` rebuilds its files from `index.css`, `components/ui` and `scripts/design-system/content/`. `npm run design-system:check` renders every preview in both themes.

Three lessons came out of the build:

- **Bare channels need a translation layer.** `index.css` stores `234 89% 55%`, and Tailwind wraps it in `hsl()`. The artifact stores full colours, so the bundle's Tailwind config reads `var(--primary)` and applies alpha with `color-mix()`.
- **A bundle that borrows React must lend it to CommonJS too.** rolldown kept `require("react")` inside `use-sync-external-store`, and every preview crashed. Serving React as a CommonJS module that returns `window.React` fixed both import styles.
- **Previews must not grab focus.** An overlay that opens by default moves keyboard focus into its frame, so the host page can jump. Radix Select also closes on window blur and resize. Previews now open overlays without focus, Select shows closed states, and the check fails when a preview takes focus.

## CI privacy and isolation checks (26 October 2026)

Owner repair checked the portfolio correctly but also printed its total value in public workflow logs.
The success message now reports only the position count. The positive-value check stays in place.
Production Check also verifies an allowed VPS SSH connection and blocked SSH connections to both protected computers.
The target addresses stay in a repository secret. A live audit must confirm both computers are online independently.

## Legend-linked chart highlights (26 October 2026)

Hovering or focusing a portfolio chart legend item now highlights its matching point.
The explanation and marker share one active milestone kind. A static ring makes the point easy to locate.
Grouped events use one ring. Dismissal and range changes clear the highlight.
Live quotes move valid selections to their current observation. Selections clear when their milestone disappears.

## Dashboard milestone dates (25 October 2026)

The net worth rail now shows the actual start, high, and drawdown trough dates below its figures.
DD from ATH reads `Today (Live)`. The portfolio chart marks highs, drawdown troughs, and the live value with small shapes and a muted legend.
YTD Start keeps its banner date without a chart marker. Coincident events share a legend entry.
Hover or arrow-key navigation reveals each marker's meaning. Legend controls also open explanations by keyboard focus or tap.
The UI sweep also fixed tooltip edge spacing, pointer clicks resetting the selected date, and percentage ticks rounding small moves to zero.

Dates and values come from one chronological timeline. A current quote follows today's snapshot, so the chart includes intraday changes.
Long charts retain milestone observations during downsampling. Short ranges omit events outside the displayed history.
Daily drawdown uses consecutive calendar-day closes. Intraday changes and missing days cannot masquerade as one-day losses.
Zero declines have no invented trough date. YTD queries include today's snapshots and match the summary's UTC year boundary.

## Private CI administration (25 October 2026)

Closing public administration ports also closes the route used by deployment jobs.
The four production workflows now connect through ephemeral Tailscale nodes first.
Each workflow has a separate GitHub OIDC identity restricted to this repository and `main`.
The network permits only VPS SSH and HTTPS, with no access to personal devices.
OpenSSH still enforces the existing database key's fixed read-only commands.

New destination secrets keep the old workflows usable while private routes are prepared.
Merge only after those routes and identities exist. Then verify deployment and production checks before closing public administration.
The [runbook](docs/solutions/2026-10-25-private-ci-access.md) separates preparation from live verification.

## Private database access (24 October 2026)

A disabled Coolify public-access switch did not remove Docker's host port mapping.
The backend and GitHub checks still used that public database route.
The focused repair moved backend traffic to Docker's private network.
Developer sync now reads through SSH. GitHub checks use a separate key that permits
only three fixed read-only operations. Host backups already use Docker directly.

Sync now completes its dump before changing local data. A failed dump cannot start
a restore. A failed restore rolls back its transaction. The connection-only mode
checks both databases without copying production data.

Live configuration changes and verification are tracked in private operations notes.
See the [runbook](docs/solutions/2026-10-24-private-postgres-access.md) before deployment.

The rollout completed on 25 October, Singapore time. Public connections are refused,
and the app, SSH checks, developer sync check, and backup command still work. The
database kept its original image and volume. Coolify's pending-change badge remained,
so we verified the saved settings, generated Compose file, and running container directly.

_Building a personal finance command center from scratch_

---

## The Vision: Why Build This?

Picture this: You've got crypto on Binance, stocks on Interactive Brokers, some ETH staked in DeFi, a couple of NFTs you're still holding (and slightly regretting), and maybe a small angel investment in a friend's startup. Where do you go to see your actual net worth?

**Nowhere.** That's the problem.

Existing tools either focus on one asset class (crypto-only, stocks-only) or they're bloated enterprise solutions that cost $500/month. I wanted something that:

1. Shows my **complete** financial picture in one place
2. Tracks performance over time (did I actually beat Bitcoin this year?)
3. Handles multiple currencies (USD for global assets, SGD for local expenses)
4. Lets me track investor stakes (when friends/family invest with you)
5. Is **mine**—not some third-party service with access to my data

So I built it.

---

## The Architecture: A Monorepo Story

This project uses a **monorepo** structure—two separate apps (frontend + backend) living in one repository. Think of it like a duplex: two independent living spaces sharing one lot.

```
foliobuddy/
├── packages/
│   ├── backend/    ← Express.js API server
│   │   ├── src/
│   │   │   ├── lib/        ← Shared utilities (logger, constants, pagination, tradePnL)
│   │   │   ├── __tests__/  ← Unit + integration tests (vitest + supertest)
│   │   │   ├── routes/
│   │   │   └── services/
│   │   └── prisma/ ← Database schema & migrations
│   └── frontend/   ← React + Vite SPA
│       └── src/
├── .github/workflows/ ← CI (type check + format check)
├── .prettierrc        ← Code formatting config
└── package.json       ← Root workspace configuration
```

### Why a Monorepo?

1. **Shared types:** Both apps use TypeScript. When I update an API response shape, both sides need to know.
2. **Single git history:** One `git log` shows the full project evolution.
3. **Easier deployment:** One CI/CD pipeline can deploy both.
4. **Cognitive unity:** It's one project, even if it has two runtimes.

---

## The Tech Stack: Choosing Our Tools

### Backend

| Tool           | Why This One?                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| **Express.js** | Simple, battle-tested, zero magic. When something breaks, I know exactly where to look.              |
| **Prisma**     | Type-safe database access. Auto-generated TypeScript types from the schema. Migrations are painless. |
| **PostgreSQL** | Production-ready relational database. Self-hosted on DigitalOcean via Coolify.                       |
| **Clerk**      | Authentication without rolling my own JWT system. Secure by default.                                 |
| **node-cron**  | Background jobs for automated snapshots and price updates.                                           |
| **Socket.io**  | Real-time WebSocket updates with auto-reconnection and polling fallback.                             |
| **Zod**        | Runtime validation that matches TypeScript types. Trust no input.                                    |

### Frontend

| Tool             | Why This One?                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| **React 18**     | The ecosystem, the community, the muscle memory.                                                   |
| **Vite**         | Blazing fast HMR. Create React App is dead; Vite is the successor.                                 |
| **React Query**  | Automatic caching, background refetching, loading/error states. Server state, handled.             |
| **Zustand**      | State management that doesn't require a PhD. Three lines to create a store.                        |
| **shadcn/ui**    | Beautiful components I can actually customize (they're copied into my codebase, not npm-imported). |
| **Recharts**     | Charting that works with React's mental model.                                                     |
| **Tailwind CSS** | Utility-first CSS. Never context-switch to a stylesheet again.                                     |

---

## The Database Schema: Modeling Money

The database is the heart of this system. Let me walk you through the key models:

### The Core Entities

```
User
  ↓ owns many
Position (what you hold right now)
  ↓ references
Asset (what the position is in)

User
  ↓ records many
Trade (historical buy/sell activity)

User
  ↓ snapshots
Snapshot (portfolio state at a point in time)
  ↓ contains
SnapshotPosition (position details at snapshot time)

User
  ↓ has many
Investor (external stakeholders with stakes)
  ↓ tracks
InvestorStake (historical stake changes)
```

### Why Separate Position and Trade?

Great question. They serve different purposes:

- **Position** = "What do I own RIGHT NOW?"
  - Real-time market value
  - Current unrealized P&L
  - Storage location (wallet, exchange, DeFi)

- **Trade** = "What did I buy/sell?"
  - Entry/exit prices
  - Direction (long/short)
  - Realized P&L
  - Historical record for analytics

You can have closed trades that no longer affect positions. You can have positions that weren't from trades (airdrops, mining, etc.).

### The Asset Model

```prisma
model Asset {
  id            String   @id @default(uuid())
  symbol        String   @unique
  name          String
  category      Category // LIQUID_CRYPTO, STABLECOIN, NFT, ANGEL, CASH
  coingeckoId   String?  // For price fetching
  currentPrice  Float?
  priceChange24h Float?
  lastPriceUpdate DateTime?
}
```

**Why `coingeckoId`?** CoinGecko uses different identifiers than trading symbols. "BTC" is "bitcoin" in CoinGecko. This mapping field lets us fetch prices automatically.

**Why nullable prices?** Not all assets have live prices. An angel investment in a startup has no market price until exit.

### The Snapshot System

This is where the magic happens for performance tracking:

```prisma
model Snapshot {
  id               String   @id @default(uuid())
  userId           String
  timestamp        DateTime
  type             SnapshotType // DAILY, WEEKLY, MONTHLY

  // Portfolio state
  totalValueUsd    Float
  totalValueSgd    Float

  // Benchmarks (for comparison)
  btcPrice         Float?
  ethPrice         Float?

  // Performance metrics
  dailyReturnPct   Float?
  weeklyReturnPct  Float?
  monthlyReturnPct Float?
  ytdReturnPct     Float?

  // Benchmark comparison
  btcOutperformPct Float?   // Did I beat Bitcoin?
  ethOutperformPct Float?   // Did I beat Ethereum?

  // Position details at snapshot time
  positions        SnapshotPosition[]
}
```

**Why capture BTC and ETH prices in snapshots?**

Because "I made 50% this year" means nothing if Bitcoin made 100%. The only honest question is: "Did my active management beat just holding BTC/ETH?"

---

## The Data Flow: A Journey Through the Stack

Let's trace what happens when you open the dashboard:

### 1. Authentication (Clerk)

```typescript
// Frontend: App.tsx
<ClerkProvider>
  <SignedIn>
    <Dashboard />  // Only renders if authenticated
  </SignedIn>
  <SignedOut>
    <SignInButton />
  </SignedOut>
</ClerkProvider>
```

Clerk handles the OAuth flow, stores the session, and provides a JWT token.

### 2. API Request with Auth

```typescript
// Frontend: api.ts
const api = {
  async getPositions() {
    const token = await clerk.session.getToken();
    return fetch('/api/positions', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  },
};
```

### 3. Backend Authentication Middleware

```typescript
// Backend: auth.ts
export const requireAuth = ClerkExpressRequireAuth();

// routes/positions.ts
router.get('/', requireAuth, async (req, res) => {
  const userId = req.auth.userId;
  // Now we know who's asking
});
```

### 4. Auto-Create User Pattern

First-time users don't exist in our database yet. We handle this gracefully:

```typescript
// middleware/auth.ts
export const ensureUser = async (req, res, next) => {
  const clerkId = req.auth.userId;

  let user = await prisma.user.findUnique({
    where: { clerkId },
  });

  if (!user) {
    // First time? Create the user record
    user = await prisma.user.create({
      data: { clerkId },
    });
  }

  req.userId = user.id; // Attach for route handlers
  next();
};
```

### 5. Data Fetching with React Query

```typescript
// hooks/usePortfolio.ts
export function usePositions() {
  return useQuery({
    queryKey: ['positions'],
    queryFn: api.getPositions,
    staleTime: 30 * 1000, // Fresh for 30 seconds
  });
}
```

React Query handles:

- Loading states (`isLoading`)
- Error handling (`error`)
- Automatic refetching when tab becomes visible
- Caching (no unnecessary requests)

---

## The Price Feed: Respecting Rate Limits

CoinGecko's free tier has strict rate limits. Abuse them, get blocked. Here's how we play nice:

### The Queue System

```typescript
// services/priceService.ts
class PriceService {
  private requestQueue: Promise<any> = Promise.resolve();
  private lastRequestTime = 0;

  async fetchPrice(coingeckoId: string) {
    // Queue this request behind previous ones
    this.requestQueue = this.requestQueue.then(async () => {
      // Ensure 2.1 seconds between requests
      const timeSinceLastRequest = Date.now() - this.lastRequestTime;
      if (timeSinceLastRequest < 2100) {
        await sleep(2100 - timeSinceLastRequest);
      }

      this.lastRequestTime = Date.now();
      return this.callCoinGeckoAPI(coingeckoId);
    });

    return this.requestQueue;
  }
}
```

### Batch Requests

Instead of 50 requests for 50 coins, we make 1 request for 50 coins:

```typescript
const ids = coins.map((c) => c.coingeckoId).join(',');
const response = await fetch(
  `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`
);
```

### In-Memory Price Cache (TTLCache)

The ad-hoc `Map` cache was replaced with a generic `TTLCache` utility supporting configurable TTL and LRU eviction:

```typescript
// lib/TTLCache.ts — reusable across services
const cache = new TTLCache<string, number>({ ttlMs: 30_000, maxEntries: 500 });
cache.set('bitcoin', 95000);
const price = cache.get('bitcoin'); // null if expired
```

This reduced `priceService.ts` from 528 to 355 lines. The `updatePositionValues` method now filters by changed asset IDs, avoiding unnecessary DB writes for positions whose prices didn't change.

---

## The Scheduler: Automation That Works

Background jobs run via `node-cron`. They're the heartbeat of the system.

```typescript
// services/scheduler.ts

// Refresh prices every minute
cron.schedule('* * * * *', async () => {
  await priceService.updateAllPrices();
});

// Daily snapshot at 5am Singapore time
cron.schedule(
  '0 5 * * *',
  async () => {
    await snapshotService.createDailySnapshots();
  },
  { timezone: 'Asia/Singapore' }
);

// Catch-up on server restart
await snapshotService.createMissedSnapshots();
```

The daily boundary is deliberately expressed in `Asia/Singapore`, not as a server-local or UTC
hour. At 5am SGT the UTC date is still the previous day, so catch-up windows and first-of-month
checks must also use the Singapore calendar day or they will skip/shift snapshots around month-end.

### The Catch-Up Pattern

What if the server was down on January 1st? We'd miss the monthly snapshot. The catch-up logic handles this:

```typescript
async createMissedSnapshots() {
  const lastSnapshot = await prisma.snapshot.findFirst({
    where: { type: 'DAILY' },
    orderBy: { timestamp: 'desc' }
  });

  const daysSinceLastSnapshot = differenceInDays(
    new Date(),
    lastSnapshot?.timestamp ?? startOfYear(new Date())
  );

  // Create backfill snapshots for each missed day
  for (let i = daysSinceLastSnapshot; i > 0; i--) {
    await this.createSnapshotForDate(subDays(new Date(), i));
  }
}
```

---

## Trade Analytics: Making Sense of History

The `/api/trades/analytics` endpoint calculates trading performance:

```typescript
// What we compute:
{
  totalTrades: 47,
  openTrades: 3,
  closedTrades: 44,
  winningTrades: 28,
  losingTrades: 16,
  winRate: 63.64,           // % of trades that were profitable
  totalProfit: 12500,        // Sum of winning trades
  totalLoss: 4200,           // Sum of losing trades
  profitFactor: 2.98,        // totalProfit / totalLoss
  averageWin: 446.43,
  averageLoss: 262.50,
  bestTrade: { ... },
  worstTrade: { ... },
  longStats: { ... },
  shortStats: { ... },
  monthlyPnL: [
    { month: '2025-01', pnl: 2500 },
    { month: '2025-02', pnl: -800 },
    // ...
  ]
}
```

**The Key Insight: Profit Factor**

Win rate alone is misleading. You could win 90% of trades but lose money if your losses are 10x your wins.

Profit factor = total gains / total losses

- Below 1.0 = losing money
- 1.0-1.5 = break-even zone
- 1.5-2.0 = solid
- 2.0+ = excellent

**Derived Metrics (Client-Side)**

The backend provides raw analytics (win rate, avg win/loss, profit factor). The frontend derives additional insights without needing backend changes:

- **Expectancy** = (win rate × avg win) − (loss rate × avg loss). This is the expected profit per trade — the single most important number for knowing if your system works.
- **Risk:Reward Ratio** = avg win ÷ avg loss. Shows if your winners are bigger than your losers. A 1:2 ratio means avg win is 2x avg loss.
- **Best & Worst Trade** — already computed by the backend but now displayed in the stats card with asset name, date, and P&L percentage.

**Visual Design Choices:**

- Win rate uses a green/red proportional bar (not just a number)
- Avg Win vs Avg Loss shown as comparison bars for instant visual imbalance detection
- Metric labels have dotted underlines and show formula/definition tooltips on hover
- Contextual ratings on Profit Factor and R:R ("Excellent", "Strong", "Marginal")

---

## The Investor System: Tracking External Capital

When friends or family invest with you, you need to track their stake:

```prisma
model Investor {
  id             String   @id @default(uuid())
  name           String
  stakePct       Float    // Current percentage of portfolio
  initialCapital Float    // What they put in
  currentValue   Float    // What it's worth now
  stakes         InvestorStake[]  // Historical changes
}

model InvestorStake {
  id         String   @id @default(uuid())
  investor   Investor @relation(...)
  stakePct   Float
  effectiveDate DateTime
  notes      String?
}
```

### The Dashboard Filter

Users can filter the dashboard by investor. When you select "Mom's stake (25%)", all values multiply by 0.25:

```typescript
// Dashboard.tsx
const stakeMultiplier = selectedInvestor ? selectedInvestor.stakePct / 100 : 1;

const displayedNetWorth = totalNetWorth * stakeMultiplier;
```

This answers: "How much is Mom's portion worth today?"

The default now prefers the primary owner investor when one exists. That's a subtle but important choice: most of the time the dashboard should open on the owner's view, not on an ambiguous blended state.

---

## Frontend State Management: The Right Tool for Each Job

We use **two** state management approaches:

### React Query: Server State

Data that lives on the server (positions, trades, snapshots):

```typescript
// Server state - React Query handles it
const { data: positions } = usePositions();
const { data: trades } = useTrades();
```

React Query handles caching, refetching, and synchronization.

### Zustand: Client State

UI preferences that don't need a server:

```typescript
// Client state - Zustand store
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const useCurrencyStore = create(
  persist(
    (set) => ({
      currency: 'USD',
      toggleCurrency: () =>
        set((state) => ({
          currency: state.currency === 'USD' ? 'SGD' : 'USD',
        })),
    }),
    { name: 'currency-preference' } // Persists to localStorage
  )
);

// Theme store for dark mode
export const useThemeStore = create(
  persist(
    (set, get) => ({
      theme: 'dark', // 'light' | 'dark'
      setTheme: (theme) => set({ theme }),
      cycleTheme: () => {
        const next = get().theme === 'light' ? 'dark' : 'light';
        set({ theme: next });
      },
    }),
    {
      name: 'theme-storage',
      onRehydrateStorage: () => (state) => {
        if (state) applyTheme(state.theme); // Apply theme on load
      },
    }
  )
);
```

**Why not just use one?** Because they solve different problems:

- Server state needs syncing, caching, revalidation
- Client state needs persistence, instant updates, no network

---

## The Component Architecture: Building Blocks

### The shadcn/ui Pattern

Instead of installing a component library, shadcn/ui **copies** components into your codebase:

```
components/ui/
├── button.tsx      // Your button, fully customizable
├── card.tsx        // Your card
├── dialog.tsx      // Your dialog
└── ...
```

**Why this approach?**

1. No npm version conflicts
2. Full control over styling
3. Only include components you use
4. Learn from reading the code

### The Dashboard Composition

```typescript
// pages/Dashboard.tsx
<div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
  <NetWorthCard
    value={netWorth * stakeMultiplier}
    currency={currency}
  />
  <AllocationCharts positions={positions} />
  <PerformersCard
    top={topPerformers}
    worst={worstPerformers}
  />
  <PortfolioChart snapshots={snapshots} />
  <TradeStatsCard stats={tradeStats} />
</div>
```

Each card is self-contained. Data flows down, events bubble up.

Recent refinement: the stat strip was merged into NetWorthCard as an equal-width 6-column grid (`grid-cols-6 divide-x`) with HelpTooltips on every label. `Exposure` and `Positions` link to Portfolio, `Trades` links to Trades. Exposure now means the whole market-risk side of the portfolio — crypto, equities, unit trusts, alternatives, plus local perp exposure — while deliberately excluding stablecoins, cash, and custody. The card shows investor context in its title (`Net Worth (Nemo)`). PerformersCard went borderless (no Card wrapper) — plain list with divide-y, subtle rank numbers. Allocation chart tooltips were replaced with hover info inline in the card header row (Recharts Tooltip caused overlap). Benchmark chart Portfolio legend color was fixed to match the actual line (#64748B slate, not indigo). All pages now use staggered fade-in-up entrance animations (60ms intervals, prefers-reduced-motion respected) and consistent header sizing (`text-2xl font-bold`, `size="sm"` buttons). The overall aesthetic follows Linear/Raycast (calm, precise) rather than generic SaaS dashboard patterns.

Recent Trades refinement: the original Trades page is now the default Review lens — collapsed analytics card, collapsed P&L by ticker card, then the familiar All/Open/Closed table. Two extra lenses sit beside it instead of replacing it: Ticker Dossier opens via `?ticker=SOL` and shows a symbol-specific review plus focused tape; Monthly Postmortem lives at `?view=monthly`, with month chips, repeatable-edge tags, loss review, and an open-trade watchlist. The trick was not to bulldoze a working journal, but to add side rooms where deeper questions can live.

Follow-up quality sweep: the trade lens code got split along a cleaner fault line. `Trades.tsx` now owns routing, query params, dialogs, and the shared tape. `TradeLensViews.tsx` owns the ticker/monthly UI. `tradeLensModels.ts` owns the pure aggregation math. That split made lint and React Doctor happy again, but more importantly it stops the journal page from turning into a filing cabinet with a router bolted on the front.

Small UX polish that matters: Trade Tape rows now behave like Portfolio rows. Click a trade, or focus it and press Enter/Space, and a compact detail dialog opens with side, status, size, prices, dates, realized P&L, notes, and the same Copy/Edit/Delete actions. The action cell stops event propagation so a copy or edit click stays a copy or edit click, not an accidental dialog open.

Shell refinement: the left sidebar now has a Codex-style collapsible desktop rail. Expanded mode stays at 256px with labels and shortcuts; collapsed mode persists as a 72px icon rail with right-side tooltips. Mobile deliberately ignores the rail preference and keeps the full drawer, because a tiny icon rail on a phone is clever in exactly the wrong way.

---

## Lessons Learned the Hard Way

### The Stock That Shared a Ticker With a Stablecoin

**The bug:** "Why can't I find $USDE (StablecoinX) on my asset search for equities?" Yahoo lists StablecoinX Inc. on Nasdaq as `USDE`, so it looked like a search gap. It was three bugs stacked on top of each other, and each one hid the next. First, company-name search was broken for _every_ stock: yahoo-finance2 checks Yahoo's reply against a strict schema that expects the label `typeDisp: "equity"`, Yahoo now sends `"Equity"`, and the library threw away the whole response. The provider caught the error, its lookup fallback got HTTP 429, and only exact-ticker lookups survived, so "Nvidia" and "StablecoinX" returned nothing while "NVDA" still worked (the same failure broke the ISIN lookup behind unit-trust PDF import). Second, typing the ticker did reach the backend, but the equity picker hid any Yahoo hit whose ticker matched _any_ catalog asset, and the Ethena USDe stablecoin is stored as `USDE`. Third, and worst: had the picker shown it, `POST /assets/from-provider` reused any asset with the same symbol, whatever its class, so the StablecoinX position would have been silently attached to the stablecoin and valued at about $1 a share under Cash.

**The fix:** Search skips the library's validation (`validateResult: false`) and `searchQuotesOf()` keeps only well-formed quotes, since the provider already filters by type and currency itself. The picker hides a hit only when it is already listed (`isListedEquityCandidate`: same Yahoo id, or the same ticker on an existing equity). Asset resolution now matches identity first (the provider pair and CoinGecko id in the two create routes; CoinGecko id and unit-trust ISIN in the bulk imports), then symbol only within the same category group, via one helper in `lib/domain.ts` (`sameClassSymbolWhere` for Prisma, `sameClassSymbolKey` for in-memory maps), used by from-provider, from-coingecko, position bulk import and trade bulk import. An adversarial review then caught a regression in the fix itself: position import fills a missing `category` with `LIQUID_CRYPTO`, so hand-written JSON without one would have created an unpriceable crypto duplicate of an existing stock. Rows without a category now reuse a same-ticker asset only when a single category group holds that ticker and the row's price feed agrees, and otherwise fail with "add category" instead of guessing. A second review pass made the create routes check the exact provider pair before the legacy `coingeckoId` column, so a backfill can't collide with the row that already holds the pair. A regression test runs the real yahoo-finance2 library against the captured Yahoo payload, and every new regression test was checked to fail on the old code (the "still ..." tests guard old behaviour and pass on both).

**The lesson:** A ticker is a label, not an identity. `Asset.symbol` was never unique in the schema, yet code path after code path treated it as if it were (the follow-up below found nine more), and they only disagreed once two asset classes collided (USDE here; `BTC` is also both a coin and a spot ETF). Match on the real identity first (provider id, CoinGecko id), and treat a symbol match as a hint that only counts inside the same class. And when an upstream library validates data you already validate yourself, its strictness is a liability: a cosmetic change on Yahoo's side silently emptied a core feature.

### The Nine Other Places a Ticker Pretended to Be an ID

**The bug:** The StablecoinX fix closed the door it was asked about, and a sweep for the same mistake found nine more. Adding fiat cash `USD` was refused if any asset, say ProShares' `USD` ETF, already used that ticker. A new unit trust whose fund code matched a stock got "Existing symbol belongs to a different fund or share class". Both crypto pickers hid a real CoinGecko coin whenever an equity shared its ticker. The Trades page merged a bitcoin trade and a bitcoin-ETF trade into one "BTC" dossier, named after whichever came first. Snapshot detail labels picked a USDE asset at random, and "Copy positions" then wrote that guess into import JSON. Trade JSON import created equity rows with no provider id, so they could never be priced. Worse, the equity picker counted that dead row as "already listed" and hid the real Yahoo listing. Position import had no provider-id lookup at all and showed raw Prisma errors (table and constraint names) to users. Demo mode copied all of it, and even matched two unrelated rows because `null === null`.

**The fix:** Same rule everywhere: identity first (provider pair, CoinGecko id, ISIN), then a ticker only inside the same class. Imports now create rows through one helper, `importPriceFeed()` (equity → Yahoo ticker, coin → CoinGecko id, unit trust → manual), so every new row is one the price job can read. Snapshot rows now store `assetId`. That took a small additive migration: a nullable column with no foreign key, so history survives a deleted asset. Older rows still resolve by ticker. When the ticker is shared, they pick the one asset you held in an owned position that already existed when the snapshot was taken, and otherwise say "unknown class" instead of guessing, so copied JSON asks for a category rather than binding to the wrong asset. A review pass tightened that rule: the first version counted positions held for someone else and positions opened months later. Trades views key by asset id. The URL keeps a readable `?ticker=BTC` and adds `&asset=` only when two traded assets share the ticker, labelled "BTC · Crypto" and "BTC · Equity" (then by name, then numbered, so two rows can never share a label). Only an equity's ticker is ever used as a Yahoo id; a fund code could name an unrelated Yahoo instrument. Bulk rows (positions, trades, snapshots) report fixed text for database errors. Every new test was checked by reverting its fix and watching it fail.

**The follow-up:** Rows the old imports had already written still needed rescuing. Picking the real Yahoo listing (or the row itself) now adopts the identity onto an unpriced same-class row, but only when that row has no identity of its own. The first version of that rule would have repointed a legacy Uniswap row to any other coin trading as "UNI", and a review caught it. `scripts/repair-unpriced-equities.ts` fixes existing rows in bulk. It runs as a dry run by default and can fold a dead row into the live listing, moving every reference before the delete, because deleting an asset cascades to its positions and trades. One more rule surfaced along the way: Yahoo writes non-US shares with an exchange suffix (`D05.SI`), so a bare ticker on an SGD row names the wrong company and is never used as a Yahoo id.

**The lesson:** When you fix a "wrong identity" bug, grep for its siblings before you close it. Every `findFirst({ where: { symbol } })` was the same bug waiting for a collision. And "unknown" is a valid answer: a label that admits it can't tell two assets apart is safer than a confident guess that an import will later treat as fact.

### The News Tab That Couldn't See Singapore

**The bug:** "It doesn't have the latest news for all my equities, only maybe the top few holdings." It looked like a display limit, and there was one (only the 25 largest holdings were ever fetched), but the real culprit was the question we asked. The feed queried Yahoo's search endpoint by ticker, and Yahoo only answers ticker queries for US listings. Probed live from Singapore: `D05.SI` (DBS), `O39.SI` (OCBC), `7203.T` (Toyota), `285A.T` (Kioxia) and `EQNR.OL` each returned zero headlines. `SOL-USD` returned zero too, and `BTC-USD` returned seven, only one from the last two weeks, so the 14-day filter hid the rest. A holding with no stories simply didn't get a group, so these holdings never looked broken; they looked absent. The first idea on the table, a search bar, would have searched an empty result: typing "DBS" would have shown nothing.

**The fix:** Ask by name, check the answer, and add a second source where the first is thin. `news/newsQuery.ts` gives every holding a query _plan_: US tickers stay tickers; exchange-suffixed listings ask for the cleaned company name; coins ask for the coin name ("Solana"). Cleaning matters: "Singapore Telecommunications Limited" returned 0 headlines, the same name without "Limited" returned 13. Name queries also drag in loosely related stories, so a result survives only if Yahoo tagged it with the holding's ticker (`relatedTickers`) or its headline names the company. That second rule exists because Toyota's coverage is tagged with its US listing `TM`, not `7203.T`. Yahoo still barely covers SGX even by name (DBS: one headline in 30 days), so Singapore listings also ask Google News RSS for the exact company name: 23 DBS stories in 14 days, mostly The Straits Times and The Business Times. Because that feed is unofficial, it is fenced off from ever breaking the page: 5-second timeout, 15-minute cache, and a pause after a blocking status or a "200 OK" that turns out to be a consent page instead of RSS. Its links are opaque Google redirects, so source tiers read the publisher's own site from the feed and AI summaries skip those stories. With coverage fixed, the page could get shorter: each holding is one card (its top story plus "N stories"), quiet holdings share one line, and a holding search opens a per-holding page with 60 days of news. Live, DBS, Singtel and CICT went from zero stories to 10–12 each in the feed and about 40 on their own pages. A security review before shipping then caught two traps in the new code. First, `Asset.name` has no length limit, and stripping legal suffixes one at a time is quadratic: a 64,000-character name froze the server for 1.6 seconds, and a 1 MB one would have frozen it for minutes, for every user. The name is now cut to 200 characters before any regex touches it. Second, the RSS reader would have read markup _inside_ a CDATA block as real tags, so a headline containing `</item><item>` could forge a story. CDATA is now neutralized first, and every item must link through `news.google.com`. A follow-up then capped names (200 characters) and symbols (40) at every API route that writes catalog rows, including `/assets/from-coingecko`, which turned out to have no validation at all, so the news bound is now defense in depth for rows written before the cap.

**The lesson:** An empty API result is information about your _question_, not about the world. Before designing UI around missing content, check whether the source can answer at all: five minutes of probing a handful of real tickers turned "add a search bar" into "fix the query, then add the search bar". And when the right query differs by market (tickers in the US, names elsewhere), give each item an explicit plan with its own relevance check. It is easier to test and extend than special cases scattered through a fetch loop, like a travel adapter per country instead of rewiring the plug. Finally, any text you didn't write (a stored name, a third-party feed) is hostile input: bound its size before a regex runs, and never let its contents decide where structure begins.

### The Country That Passed for a Company

**The bug:** TSMC's Taiwan listing (`2330.TW`) counted any headline containing "Taiwan" as TSMC news, so "Taiwan chip exports hit record" landed on the holding. The headline gate uses the first distinctive word of the company's name, and "Taiwan Semiconductor Manufacturing" starts with a place name that wasn't on the generic-word list (Korea, Japan and Singapore were).

**The fix:** The obvious fix was one word: add "taiwan" to the list. A live probe first showed that alone would have emptied TSMC's feed. Of 30 Yahoo results, none was tagged `2330.TW`; all TSMC coverage is filed under the US ADR `TSM`, so the name term was the only thing letting real stories through. Accepting the `TSM` tag instead went too far the other way: it admitted about 25 of 30, mostly multi-stock listicles. The final version supplies the names headlines actually use (`TSMC`, `Taiwan Semiconductor`). On the same live results, it kept 11 stories instead of 9. It gained four TSMC stories the old term missed and dropped the two that only mentioned Taiwan.

**The lesson:** A filter fix changes what gets through in both directions, so measure both before shipping. "Remove the false positive" can quietly remove everything, and the sources that decide (here, which ticker Yahoo tags) are data to check, not assumptions.

### Letting Trusted Analysts Into the News Tab

**The ask:** "Include X posts as sources as well," using the accounts validated in the (private) validatex repo: a 35-handle roster where every account already has a role, from anchor sources down to radar-only names. Three of the design's biggest decisions came from measuring, not guessing. First, cost: twitterapi.io charges per returned post (plus a 15-credit minimum per call), so polling each account's timeline would re-buy its latest 20 posts every 15 minutes, about $300 a month. One batched search per eight handles (`from:a OR from:b … since_time:…`) pays only for new posts: about $3. The first live run then showed every batch paying for an empty second page, because X hands out a "next page" cursor even when nothing follows; stopping at the first already-stored post halved the calls. Second, matching: 90 days of validatex data showed the two strongest anchors never used a cashtag. They write "SK Hynix" and "Samsung", so a cashtag-only matcher would have silently dropped the best sources. Third, privacy: the collector searches the whole roster regardless of who holds what, so the provider never learns a portfolio, and the roster itself travels as an env secret because this repo is public.

**The tuning:** The first dry run over 238 real posts looked plausible until we read the matches: a market wrap that named two photonics holdings more than 300 characters in, a ticker-list brag about recent gains that matched every name on it, and an offhand metaphor about online reviews that matched a big tech holding. Measuring where each holding was first mentioned split the good from the bad: real matches named the company early, the way a headline does, while wraps and asides named it hundreds of characters in. The instinct was to tighten the window to 80 characters; checking 90 days of anchor posts first reversed that. Posts naming a company at 80–140 characters were still on-topic, typically a source tag or context clause first and then the company, so the window became 140. Watchlists (4+ cashtags) and questions are capped at low importance, and in the main feed a corroboration post must actually report an event to appear. Anchors appear on their own weight, and radar posts stay on a holding's own page. Posts corroborate the press but never replace it, so an X post can't be a Top story. Mutation testing found that the test for that rule could never fail: a single post was already too weak to qualify, so deleting the rule broke nothing. The real risk is two roster accounts relaying the same headline, which clusters into a "corroborated" story, and the test now covers exactly that. One more catch before shipping: a security review found that a code comment named two roster accounts and a lessons entry quoted real posts, which would have leaked the private roster into this public repo. Both are rewritten, and the rule is now written down: never name roster accounts or quote their posts in code, docs or tests.

**The lesson:** A heuristic is only as good as the data you tuned it on, so tune it on real data and read the results, not just the counts. "Mentioned in the post" and "about the post" are different things, and the gap only shows when you look at actual matches. Before tightening a threshold, check what it would cost on a bigger sample; here the careful answer was the opposite of the instinctive one. And test the rule, not the example: a test that passes whether or not the code exists is decoration, and deleting the line under test is the quickest way to find out.

### The Tooltip That Inherited Its Parent's Bad Habit

**The bug:** Hovering a `?` in the Dashboard's Net Worth rail showed a popup sliced mid-sentence: "Largest peak-to-trough decline in your p". Measured in the browser, the popup was 238px wide but its text wanted 379px — 141px cut off, all on one line. The popup never asked for one line. It _inherited_ it: our `TooltipContent` renders Radix's content without a `Portal`, so the popup lives in the DOM right beside its `?` button — inside the rail's label row, which is `whitespace-nowrap` so labels like "DD from ATH" never wrap in their 9rem cells. `white-space` is an inherited CSS property (like `color` or `font-size`), so it flowed down into the popup; the text refused to wrap, hit `max-w-[240px]`, and `overflow-hidden` trimmed the rest. The same `?` on the Portfolio hero always worked, because that label row has no `nowrap`. The tempting suspect, the rail's `overflow-x-auto`, was innocent: Radix positions the popup with `position: fixed`, which escapes ancestor overflow clipping.

**The fix:** Two steps, on purpose. First a one-class patch (`whitespace-normal` on `HelpTooltip`) that fixed the symptom with zero blast radius. Then the cure: the shared `TooltipContent` now renders inside `TooltipPrimitive.Portal` (what upstream shadcn/ui does), so every popup mounts under `<body>` and inherits nothing from wherever its trigger sits. That made the one-class patch redundant, so it was removed rather than left behind with a comment that was no longer true. Because the Portal moves the DOM for eight consumers at once, each was probed in the browser before and after: same size and position, plus a hit-test at the popup's centre, which catches both clipping and z-index burial (the collapsed sidebar rail's popup has to paint above the `z-50` aside). Light and dark both hold, because the `dark` class lives on `<html>` and portaled popups are still inside it. Two other popups turned out to be quietly inheriting as well: the Unit Trust badge (`nowrap` from its table cell) and History's zero-value warning (`font-mono` and `text-right` from its number cell). The regression test asserts the invariant itself, that the popup is not a DOM descendant of the trigger's container, and it fails on the un-portaled primitive.

**The lesson:** An un-portaled popup is a child of wherever you drop it, and children inherit: `white-space`, `font-variant-numeric`, `text-transform`, `color`. Think of a portal as moving the popup out of its parents' house — without one, it lives by the house rules. When a floating element looks wrong in only one spot, compare the _ancestors_ of the working and broken spots before touching the popup. Measure before theorizing: one DevTools snippet (`scrollWidth` vs `clientWidth`, computed `white-space`) convicted `nowrap` and cleared `overflow`. And patch narrow, then cure wide: the one-liner made the fix safe to ship, and a before/after probe of every consumer is what made touching a shared primitive boring instead of scary.

### The Page That Loaded Nothing While Offline

**The bug:** Open the News tab while offline, or in a background tab while a request is retrying, and the page showed its header and nothing else: no skeleton, no error, no "you're offline". React Query v5 has two flags that sound alike. `isLoading` means "no data yet _and_ a request is running"; `isPending` means just "no data yet". When the browser is offline or the tab is hidden, React Query deliberately _pauses_ the request instead of failing it, so the query is pending but not fetching, and `isLoading` is false. The page checked `isLoading` for its skeleton, then "is there an error?", then "is there data?", and fell through every branch to nothing. It's like a shop sign that says "Open" only while the cashier is ringing someone up: between customers, the shop looks closed.

**The fix:** First-load skeletons on News, the Dashboard, Portfolio, Trades, History and Investors now check `isPending`. The Dashboard had the same bug in a quieter form: its Net Worth hero silently vanished while both charts claimed "No data for YTD period". The other four pages didn't go blank; they showed confident empty states ("No positions yet", "$0") that were simply wrong while paused, so they got the same one-word fix, and their skeletons now announce "Loading …" to screen readers. News has a test with mocked "pending but not fetching" flags; the other five pages share one test that uses React Query's real `onlineManager.setOnline(false)` and fails on every page with the old gates. The in-app preview tab reported `document.visibilityState === 'hidden'`, which reproduced the hidden-tab pause for real: the fixed page showed its skeleton, then loaded by itself once the tab became visible.

**The lesson:** A loading flag should answer "do I have anything to show yet?", not "is a request running this instant?". Use `isPending` for that, except on queries switched off with `enabled: false`: they stay pending forever and would show an endless skeleton. And a wrong empty state is worse than a blank one: "No positions yet" invites you to add your holdings again.

### The Number Check That Took Eleven Seconds

**The bug:** The UOB statement parser asks of each line "is this just a number?" using `/^[-]?\d[\d,]*\.?\d*$/`. Two parts of that pattern can both eat digits (`[\d,]*` and `\d*`), and the dot between them is optional. So when a line is a long run of digits ending in a letter, the regex engine tries every way of splitting those digits between the two parts before giving up. 20,000 digits took 115 ms. A single 200,000-digit line took about 11 seconds, and for those 11 seconds the whole server answered nobody. Uploads are PDFs up to 5 MB, so one crafted statement was enough.

**The fix:** `/^-?\d[\d,]*(?:\.\d*)?$/` accepts the same strings, but a fraction can only start with a literal `.`, so there is exactly one way to read a run of digits. The same 200,000 digits now take 0.2 ms. "Accepts the same strings" is proven, not assumed: a test runs both patterns over every string of up to six characters built from digits, commas, dots, minus signs, letters and spaces (55,987 strings) and requires identical answers.

**The lesson:** Two neighbouring quantifiers that can match the same characters, with nothing mandatory between them, inside an anchored pattern is the classic recipe for catastrophic backtracking. It's like two people splitting a pile of coins who must try every possible split before agreeing that none works. Rewrite the pattern so each character has only one possible owner, and prove the rewrite with an exhaustive small-alphabet test rather than a handful of examples. The same scan found three lazy `.+?` / `[\s\S]*?` searches that restart at every repeated prefix (one of them cubic). Those needed parser changes; see "The Search That Restarted at Every Label".

### Keeping Agent Guides Small Without Losing Rules

The agent guides grew to 39,947 characters as features accumulated. The trim keeps commands, security rules, defaults, and gotchas in `CLAUDE.md` and its `AGENTS.md` mirror, while the full backend/frontend file map lives in [docs/CODEBASE.md](docs/CODEBASE.md). Both guides link to it and must stay under 35,000 characters. When shortening them, compare the old rules and identifiers with the new guides and linked references; a shorter paragraph is only useful if it still leads to the same action. Keep bug explanations here and operational detail in the existing runbooks.

### The Snap-Scroll Rail That Never Snapped

**The bug:** CLAUDE.md calls the Net Worth stats a "snap-scroll rail", and the classes were right there in the JSX — `snap-x snap-proximity` — yet it never snapped once. Scroll snapping is a two-party contract: the _scroller_ announces "I stop at marks" (`scroll-snap-type`) and the children say "I am a mark" (`scroll-snap-align`). Our cells were marks, but the announcement was pinned to the inner grid, a box that never scrolls; the box that does scroll (`overflow-x-auto`) computed to `scroll-snap-type: none`. It's like fitting click-stops to the contents of a drawer instead of to its runners. CSS doesn't warn when a property lands on a box it can't act on, and a rail that doesn't snap still scrolls perfectly well, so nothing ever looked broken.

**The fix:** Move the three snap classes to the scroller — and then measure, because the obvious fix shipped a new bug. Below `sm` the rail has `px-4`, and snap points are measured from the padding edge, so they landed at 16, 160, 304… The browser snapped the freshly loaded rail from 0 to 16: the first metric sat flush against the screen edge, 16px out of line with everything else on the page, and position 0 became unreachable. `scroll-px-4` tells the snap maths about the gutter (points back on 0, 144, 288…), and `sm:scroll-px-0` takes it away where the padding goes away — without that reset, cells rested 16px _inside_ the rail from `sm` up (128 instead of 144). Real input confirmed it: wheel scrolls rested on 144, 288, 288, 288 (100, 200, 260, 210 with snapping switched off) and touch swipes on 144, 288, 720, 576 (141, 321, 677, 557 without).

**The lesson:** Some CSS only works on one particular kind of box — `scroll-snap-type` on a scroll container, offsets on a positioned box, `z-index` on a positioned or flex/grid item — and fails silently anywhere else. When a component is split into "scroller plus inner grid", ask of every class which of the two boxes it acts on; this was the second bug from that same split, after the missing `relative` in the entry below. And be suspicious of the test rig before the code. The in-app browser couldn't trigger native scrolling at all — a trusted ArrowRight didn't move the rail even with snapping _off_, the control that stopped me blaming the fix — so the behavioural checks ran in a throwaway Playwright script instead. There, 40 arrow presses fired back-to-back "proved" the keyboard could no longer reach the end of the rail; at human speed it takes 13 presses at phone width instead of 24, and holding the key works too. `proximity` does mean every other press there rests 40px past an edge; `snap-mandatory` would be the fix if that ever matters.

### The Search That Restarted at Every Label

**The bug:** Three statement-parser searches found a label, then lazily walked forward to whatever follows it: UOB's `For the period from .+? to <date>`, FSMOne's fallback `Statement Period:[\s\S]*?to <date>`, and FSMOne's table header `UNIT TRUST HOLDINGS AS AT[\s\S]*?Current Market[\s\S]*?Value (B)`. On a real statement the answer sits right after the label, so each search is instant. When the answer is missing, though, the regex engine doesn't stop: it moves to the next copy of the label and walks the same text again. A crafted PDF that repeats a label thousands of times makes that quadratic, and the header search, with two lazy gaps, cubic: 800 repeats of one header fragment (32 KB) took about 230 ms, so a few megabytes would take hours. Nothing bounded the input either. PDF text is compressed, so a 5 MB upload can unpack into far more than 5 MB of text, and all of it ran through these regexes on the one thread every user shares.

**The fix:** The upload route now answers 422 when the extracted text is over 1,000,000 characters (real statements are a few KB to tens of KB). Each search now walks the text once and still returns exactly what its old regex returned, because the retries could never find anything new. FSMOne's `[\s\S]*?` gaps cross the whole document, so if nothing follows the _first_ label, nothing follows a later one: find the label once, then the next part from where it ended (`matchInOrder`). UOB's `.+?` stops at line breaks, so every label on a line searches the same rest of that line: try the first label on each line, then jump to the next line. Crafted inputs that took seconds now take under a millisecond, even at the 1M-character cap. "Exactly what the old regex returned" is tested, not assumed: each rewrite is compared with its old regex on every sequence of up to five pieces (labels in both casings, dates, a date wrapped onto the next line, each kind of line break; 37,449 to 66,430 strings), and a one-off fuzz of 200,000 statement-like texts found no difference in full parser output.

**The lesson:** A lazy quantifier after a label that can repeat is a loop hiding inside a loop. It's like searching the house for your keys, then starting over from every other door: if they weren't there the first time, a different door won't help. Ask "if this fails from the first match, can it succeed from a later one?" When the answer is no, one forward pass gives the same answer. And cap untrusted text before any regex sees it: with compressed formats, the upload size says little about how much text comes out.

### The Deadline That Couldn't Interrupt

**The bug:** The statement upload capped extracted text at 1M characters, but only after pdf.js had produced it, and pdf.js does that work synchronously on the thread that calls it: in Node, the main one. A 43 KB PDF whose ten pages share one compressed 20 MB content stream held every request for 7.4 seconds; at the 5 MB upload limit, a file like that could freeze the server for minutes. The obvious fix, a five-second deadline, can't work on that thread: a deadline is a timer, and timers fire only when the event loop is free. Measured, a 1.7-second extraction let zero timer ticks through, and a `destroy()` scheduled at 300 ms ran only after the extraction had finished. The rest of the route was unbounded too: pdf-parse's `destroy()` was never called, and every parsed holding fired a database read and a Yahoo search at once, so a crafted statement with thousands of fund codes meant thousands of outbound requests.

**The fix:** pdf-parse now runs in a worker thread (`statementParsers/pdfText.ts`) that the main thread terminates after 5 seconds. It reads at most 30 pages, reads one PDF at a time (a hostile file can hold a few hundred MB of decoded data until its deadline), has a 128 MB heap, and calls `destroy()` before it is terminated anyway. The worker is inline JavaScript, so dev (tsx), tests (vitest) and production run the same code. The route turns each outcome into a plain message, rejects statements with more than 50 holdings before any lookup, and searches Yahoo once per distinct ISIN. While a hostile PDF is read, the main thread now stalls for at most about 7 ms. Run against the same slow PDF, the old design with a main-thread `Promise.race` deadline overran a 300 ms budget to 1.2 seconds.

**The lesson:** A timeout only works if something else gets to run. When CPU-bound work runs on the event loop, nothing on that loop can stop it, like a referee who is also the one running with the ball. Enforce the budget from another thread, where terminating is always possible. And check which thread a library really uses before trusting its `async` API: `await` doesn't mean "runs somewhere else".

### The Invisible Text That Made the Whole Dashboard Scroll Sideways

**The bug:** Below the `xl` breakpoint (every phone and tablet, plus any desktop window under 1280px) the whole Dashboard could be dragged sideways into blank space. At 1024px the document measured 1453px wide; at 375px it measured 1190px, and mobile emulation zoomed out to fit — `innerWidth` read 1190 instead of 375. The culprits were three invisible, 1px-wide elements: the `sr-only` spans ("— view portfolio" and friends) inside the Net Worth rail's links. `sr-only` hides text with `position: absolute`, and an absolutely positioned box doesn't ask "which element am I written inside?" — it asks "who is my nearest _positioned_ ancestor?" Nothing inside the rail was positioned, so the answer was `<body>`. Think of `overflow-x-auto` as a shop window: it only frames what's inside the shop. Those spans were standing out on the street, at the spot where the far end of the 1296px rail would be, and the page grew to reach them. One measurement proved it: scroll the rail 300px and every cell moves 300px while the spans move 0.

**The fix:** One class — `relative` on the stat `<Link>` that owns the hidden text. The spans didn't move a pixel; they just became the rail's business, clipped by it and scrolling with it. It's also why our tables never had this bug: shadcn's `Table` wrapper is `relative w-full overflow-auto`, and that `relative` is exactly this guard — the hand-rolled rail copied the `overflow` half and not the `relative` half. jsdom has no layout engine, so the regression test can't measure widths; it names the invariant instead (every `sr-only` node in the rail needs a positioned ancestor that is also in the rail) and pins the links' exact text. It checks `textContent` rather than the accessible name because jsdom can't see the browser turn that absolute span into its own block, so it glues the words into `66.9%— view portfolio` — a quirk that would have read as a typo.

**The lesson:** A scroll container only contains what is _positioned_ inside it, so every hand-rolled `overflow-*` scroller needs a positioned ancestor for its absolute children (or should be `relative` itself, like `Table`). Two measuring traps are worth keeping too. `scrollWidth === innerWidth` is the wrong "no sideways scroll" check: a desktop scrollbar means it is never true (1018 vs 1024), and on mobile `innerWidth` _grows to match the overflow_, so it read 1190 === 1190 while the page was broken — compare against `documentElement.clientWidth`. And a sweep's all-clear only counts if the sweep can find the bug you already know: stripping `relative` at runtime had to make the scanner flag exactly these three spans (+435px) before "zero others across all seven demo pages" meant anything.

### A Healthy Deployment Can Still Break an Open Browser Tab

**The bug:** Vite gives lazy-loaded pages fingerprinted filenames. After a production release, a tab that was already open could still ask for the previous Trades chunk. The hosting fallback returned the new `index.html` with HTTP 200 for that missing JavaScript URL, so the browser rejected it and Sentry recorded `Failed to fetch dynamically imported module`. The existing error screen's Reload button only reset React's error boundary, which retried the already-rejected lazy import instead of fetching the current application shell.

**The fix:** The app now handles Vite's `vite:preloadError` event and performs one hard reload to pick up the current asset map. A session-scoped one-minute cooldown prevents a missing asset or network outage from creating a reload loop; if recovery still fails, the normal Sentry error boundary remains available. Its Reload button now always performs a real page reload.

**The lesson:** A 200 response is not proof that a chunk exists—verify its content type. Hashed assets also make deploy recovery part of the client contract: refresh stale tabs once, cap retries, and leave a truthful manual fallback.

### The Primary Theme Was the Least Accessible One

**The bug:** A full `/audit` (five parallel dimension reviews plus a script that mathematically computed WCAG contrast for every token pair in both themes) found that dark mode — our default and "optimized" theme — held nearly all the contrast failures. The root cause was subtle: `--destructive` and `--primary` are _fill_ tokens, tuned so white text sits on them nicely in buttons. But ~25 places used them _as text_: every form validation error rendered at 1.86:1 in dark mode (functionally invisible), and every selected-state chip, the active sidebar item, and link-variant buttons sat at 3.3–3.6:1. Light mode passed almost everything, so nothing ever looked broken while developing in light — and in dark, dim red error text just read as "moody design."

**The fix:** The codebase already had the cure and didn't know it — `index.css` was overriding `.text-warning`/`.text-info` to readable `-foreground` variants. We extended the same pattern: `.text-destructive` → `--loss-foreground` and `.text-primary` → a new `--primary-text` (`234 89% 72%` in dark, ~5.7:1), each including the `hover:`/`focus:` utility forms so a ghost button doesn't flip back to the unreadable fill on hover. Dark `--muted-foreground` also nudged 55%→60% so muted text on `bg-muted` surfaces (tab labels, chips, kbd hints) clears 4.5:1.

**The lesson:** Fill tokens and text tokens are different jobs, even when they share a name. And "AA-safe" claims need to say _as what_ — `--primary` was AA-safe as a button background and a contrast hazard as link text. Compute contrast mathematically per theme; eyeballing the theme you develop in tells you nothing about the other one.

### Enter on a Row's Delete Button Did the Row's Thing Instead

**The bug:** Clickable table rows implement Enter/Space via `onKeyDown` + `preventDefault()`. The action cells inside those rows only stopped _click_ propagation. So a keyboard user tabbing to Edit/Delete/Copy and pressing Enter had the keydown bubble to the row, where `preventDefault()` cancelled the button's native activation — and the row's own view/expand fired instead. Mouse users were unaffected, which is exactly why it survived: every manual test used a mouse. The best part: `TradeTable` already had the correct guard (`e.currentTarget === e.target` plus a cell-level `onKeyDown` stop) — the pattern just never made it to `PositionRow` and `SnapshotTable`.

**The fix:** Copied the TradeTable pattern to both, and wrote it into CLAUDE.md as the Clickable Rows rule.

**The lesson:** When the same interaction pattern exists in three places, an improvement to one is a bug report against the other two. Grep for siblings whenever you fix a shared pattern.

### The Sibling We Missed Anyway (Mobile Card Rows)

**The bug:** The sequel to the entry above. The `currentTarget === target` guard made it into all three _table_ components — but `PositionTable`'s mobile card rows are `div role="button"`, not `<tr>`, so the "grep for siblings" sweep (which looked at tables) never found them. A `better-accessibility` skill review caught it, and a live keyboard test on `/dev/demo/portfolio` at mobile width confirmed the failure was real: pressing Enter on a card's ⋮ actions menu opened the dropdown _and_ the position detail dialog on top of it, burying the menu.

**The fix:** Same two-line guard, plus the CLAUDE.md rule now says "non-table clickable rows need it too" and lists the mobile rows in its references. The same review also found the CreatableSelect popover's pencil/trash buttons were pointer-only (a Radix listbox only exposes arrows/typeahead to the keyboard — Tab never reaches buttons positioned inside it), so custom options now get inline Rename/Remove buttons under the trigger as the keyboard path. Reduced-motion coverage was extended to the tailwindcss-animate utilities too — `data-[state=open]:animate-in` compiles to a class a plain `.animate-in` selector can't match, so the `index.css` block uses `[class*='animate-in']` attribute selectors.

**The lesson:** "Grep for siblings" is only as good as the pattern you grep for — the guard's siblings were _keyboard-activatable rows_, not _table rows_. Name the invariant by behavior, not by markup. And keyboard bugs stay invisible until you test with a keyboard: the live `/dev/demo` route made a two-minute repro possible without touching production data.

### The Test That Stopped a "Fix" From Shipping a Bug

**The bug-that-wasn't:** React Doctor flagged `PerformersCard`'s `key={assetId}-{index}` as index-key misuse, and the audit dutifully listed it. Removing the index suffix immediately failed a test titled "renders multiple positions for the same asset without duplicate React keys" — the suffix exists because the same asset legitimately appears twice. Reverted, added a comment, and documented it as a known false positive in CLAUDE.md's React Doctor section.

**The lesson:** Linters flag patterns; tests encode intent. When a lint fix breaks a test, believe the test. Also: leaving a comment at the flagged site is what stops the next person (or agent) from "fixing" it again.

### The Theme Option That Would Crash the Shell

**The bug:** Settings offered Light / Dark / **System**, but `themeStore`'s `Theme` type was `'light' | 'dark'`. Picking System persisted an invalid value, `themeIcons[theme]` in the app shell came back `undefined`, and React crashed on every load until localStorage was cleared. The audit's five dimensions never caught it — it's a correctness bug, not a design one. It surfaced only because wiring Clerk's dark theme required actually reading the store.

**The fix:** First-class `system` support: `resolveTheme()` maps it through `prefers-color-scheme`, `useThemeEffect` follows live OS changes, the shell got a Monitor icon, and Clerk/sonner take the _resolved_ theme.

**The lesson:** When a UI dropdown offers an enum value, grep for every consumer of that enum. A `Record<Theme, Icon>` lookup is a crash waiting for the variant nobody added.

### Exposure Is Not Just Crypto

**The bug:** The Exposure stat kept its old "volatile crypto only" calculation after FolioBuddy grew into equities and unit trusts. That made the number look oddly underfed once non-crypto market assets became a real part of the portfolio.

**The fix:** Centralize the frontend meaning in `isMarketExposureCategory()`: include every owned non-stable/non-cash category, add local perp exposure, and keep custody out. Dashboard and Portfolio now read from the same idea instead of each hand-rolling the math.

### Perp Exposure Must Follow the User

**The bug:** The manual perp value was financial account state disguised as a browser preference. Portfolio saved it only in an unscoped localStorage key, so the same user saw zero on another device, while two users sharing one browser could inherit each other's exposure. Net worth stayed correct, but the Exposure KPI was silently understated or misattributed.

**The fix:** Store nullable `User.perpExposureUsd` behind the caller-scoped user-preferences API and let Portfolio and Dashboard share its React Query cache. `null` preserves a one-time migration window for a valid old browser value; `0` records an intentional clear, and every non-null server value beats stale local data. Perps still change exposure and the Cash/Perps allocation view only — never net worth or snapshots.

**The lesson:** If a value changes the financial meaning of an account, it is server state even when the input is tiny. localStorage is appropriate only as a carefully bounded migration source, not as the source of truth for authenticated portfolio data.

### Tiny Quality Gates Catch Weird Future Pain

**The bug:** A ClawPatch pass found three small cracks: root formatting ignored config/e2e files, `LOG_LEVEL=verbose` could accidentally silence even error logs, and `TTLCache` treated an `undefined` key like an empty iterator instead of a real cache key.

**The fix:** The root quality gate now checks root config, e2e files, package files, and shell script syntax. Logger env parsing validates `debug/info/warn/error` and falls back to `info`. `TTLCache` eviction now looks at the iterator's `done` flag, which is the boring-but-correct way to ask "is there an oldest entry?" instead of assuming no one would ever use `undefined` as a key.

**The lesson:** Quality tooling is most useful when it catches the little splinters before they become production mysteries. A typo in logging config and a cache edge case are not dramatic bugs, but they are exactly the sort of thing that makes a future outage feel haunted.

### A Fallback FX Rate Is Safe for Display, Toxic for Round-Trips

**The bug:** Adding a foreign-currency equity (a Tokyo or Singapore stock) shows cost in the local currency but stores USD, so it needs a live FX rate. While that rate loaded, the form seeded a rough fallback (1.35 for SGD). Editing an existing position re-displayed its stored USD cost _in local currency_ using whatever rate was on hand, then locked that value in with a one-shot flag. If the fallback fired first and the real rate (say 1.34) arrived a moment later, hitting **Save without changing anything** converted the locked-in local value back to USD at the _real_ rate — quietly shifting the stored cost basis. A no-op save corrupting money is the worst kind of bug: silent, and you would never think to look.

**The fix:** Split the two jobs a fallback does. For **creating** a position the user typed a fresh local number, so a fallback is a fine estimate. For **editing** (and the native price labels) we must wait for a _real_ rate before back-converting stored USD — a `costRateIsReal` gate that only turns true once `/fx/rates` actually has the pair (or, for SGD, the portfolio summary does). The gate has to mirror its rate source _exactly_: an early version called SGD "real" whenever the summary existed, but the summary returns the fallback when its totals are zero, so the gate also had to require `totalValueUsd > 0 && totalValueSgd > 0` to match the rate function byte for byte.

**The lesson:** A fallback value is only safe where a small error is acceptable and never round-trips. The moment you convert _back_ through it — especially on an unmodified save — an estimate becomes silent data corruption. And when a guard asks "is this value real yet?", it must use the identical condition as the thing producing the value, or the two drift apart at exactly the edge cases.

### Running the no-mistakes Gate From Windows

**The snag:** `/no-mistakes` shells out to the `claude` CLI for its review/document/PR steps and passes the whole diff as a command-line argument. On Windows the `claude` binary is an npm `.cmd` shim, so it runs through `cmd.exe`, whose command line caps at 8,191 characters. A 76 KB diff (this Asian-equities change) blew past that — `"The command line is too long."` — and no version bump fixes it, because the limit is the OS, not the tool.

**The workaround:** When the gate physically cannot start on Windows, reproduce it by hand — run the real checks it would (`npm run build`, `npm test`, `npm run domain:check`) plus a diff review, then commit and push as usual. Worth knowing before you sit waiting on a gate that was never going to run.

### Lesson 1: Prisma Cascading Deletes

**The bug:** Deleted a user, database exploded with foreign key errors.

**The fix:** Define cascade behavior in schema:

```prisma
model Position {
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
  userId String
}
```

Now deleting a user automatically deletes their positions. Prisma handles it.

### Lesson 2: FX Rate Timing

**The bug:** Portfolio showed $0 at market open because FX rates hadn't updated.

**The fix:** Hourly FX updates AND fallback to last known rate:

```typescript
async getRate(from: string, to: string) {
  const fresh = await this.fetchFreshRate(from, to);
  if (fresh) return fresh;

  // Fallback to cached rate
  const cached = await prisma.fxRate.findFirst({
    where: { from, to },
    orderBy: { timestamp: 'desc' }
  });
  return cached?.rate ?? 1.35;  // Ultimate fallback: approximate SGD/USD
}
```

### Lesson 3: Race Condition in Snapshots

**The bug:** Two snapshot jobs running simultaneously created duplicate snapshots.

**The fix:** Use database unique constraints AND check before create:

```typescript
const existing = await prisma.snapshot.findFirst({
  where: {
    userId,
    type: 'DAILY',
    timestamp: {
      gte: startOfDay(date),
      lt: endOfDay(date),
    },
  },
});

if (existing) {
  console.log('Snapshot already exists, skipping');
  return existing;
}
```

### Lesson 4: Unrealized P&L Display

**The bug:** Users thought they lost money when P&L showed red for a winning position.

**The investigation:** We were calculating P&L from total cost basis, but displaying per-unit.

**The fix:** Be consistent. Always show percentage change, which is unambiguous:

```typescript
// Clear and comparable
const unrealizedPnLPct = ((marketValue - costBasis) / costBasis) * 100;
// Returns: +23.5% or -12.3%
```

### Lesson 5: Demo mode has to be genuinely testable, not just pretty

**The bug:** The original `/dev/demo` route was fine for screenshots, but weak for real workflow testing. A form could say "success" while nothing changed on screen, which is basically a showroom car with no engine.

**The fix:** Make demo mode stateful in the browser. `/dev/demo/portfolio` now supports add, edit, delete, and import flows without Clerk or the backend. It behaves like a safe sandbox and resets on refresh.

**Scale-QA follow-up:** The same rule has to cover every visible success path, not just Portfolio. Trade import, snapshot import, investor CRUD, snapshot CRUD, and manual NAV updates all need real demo handlers and regression tests. Otherwise the UI becomes dangerous in the opposite way: it looks like a safe sandbox while returning `{ ok: true }` from a generic mock and leaving the screen stale. `src/dev/__tests__/demoMode.test.ts` now exists to pin those mocked write/import contracts. `docs/qa/user-facing-inventory.md` is the source-backed checklist for the real local scale pass: routes, roles, controls, dialogs, inputs, states, workflows, API evidence, acceptance criteria, and finite edge cases. `docs/qa/foliobuddy-user-story-tracker.xlsx` is the canonical status tracker for story status, defect IDs, fix status, and retest evidence; the 2026-06-24 fresh smoke evidence lives under `.codex-qa/current-user-story-run/`. For real local API browser QA without Clerk credentials, pair backend `ALLOW_LOCAL_AUTH_BYPASS=true` with frontend `VITE_LOCAL_AUTH_BYPASS=true`; both are local/dev-only and must never be used with production data. The frontend bypass must not touch Clerk runtime at all: it skips `ClerkProvider`, installs a no-token API getter, shows the local `LB` avatar, and leaves websocket status disconnected until a real Clerk session is used. When Clerk credentials are not available, websocket behavior is pinned by an explicit harness instead: `socketService.integration.test.ts` runs real Socket.io clients with mocked Clerk verification, and `useWebSocket.test.ts` covers reconnect and query invalidation behavior.

**Scale-QA finance-form lesson:** The shared `FormattedNumberInput` fix was only half the story. Positive-only finance forms also need real submit guards. `TradeForm`, `PositionForm`, and add/reduce edits now use `src/lib/formValidation.ts` helpers so zero, blank, negative, and incomplete numeric text cannot fire mutations before the backend Zod schemas reject them.

**The gotchas we had to fix immediately:**

- New demo assets need seeded prices or portfolio totals fall apart
- Demo ids cannot rely on plain `Date.now()` during bulk inserts
- If a demo flow mimics real editing, it has to preserve related fields like custody too
- Seeded `Position` objects are easy to corrupt if `assetId` and embedded `asset` point at different things. That exact bug made a supposed USDC position render as WLD, so the Dashboard never showed the Stables Breakdown chart. The fix was to use a `demoAsset(id)` helper instead of array indexes and seed crypto, equities, stables, SGD cash, and custody on purpose.

**Cash taxonomy follow-up:** Once fiat cash joined the old "Stables" lane, the label had to grow up. The UI now calls the section **Cash**, then asks for a **Type**: stablecoin tickers or Cash (fiat). Fiat then gets its own tiny **Currency** dropdown (USD default, then SGD/GBP), because "cash" without currency is a denomination-shaped trap. Storage follows the Type: stablecoins live on CEX/Onchain; fiat cash lives in Broker account/Bank. The important engineering move was not the rename; it was pulling broker and bank options into `positionOptions.ts`. Equities and cash broker accounts now share the same `BROKER_LOCATIONS` list, so "add Tiger here too" is one edit, not a tiny future scavenger hunt.

**Tiny display trap:** Fiat cash is manual-priced, but it is not NAV-tracked. `PositionRow` must suppress the NAV-age badge for cash-equivalent categories, otherwise a cash row says things like "NAV Today" and looks like a fund. Cash-equivalent row subtitles should also be plain "Cash"; the ticker already says USDC/USD/SGD/GBP, so "Cash USD" or a long stablecoin name is just the UI saying the quiet part twice.

### Lesson 6: Railway Deployment Gotchas

**The bug:** Backend returning 502 errors after deployment.

**The investigation:** Multiple issues compounded:

1. `prisma migrate deploy` failed because no migration files existed (we used `db push` locally)
2. Missing environment variables (CLERK keys, ALLOWED_ORIGINS)
3. Port mismatch—server defaulted to 8080, but Railway networking expected 3001

**The fix:**

- Use `prisma db push` in start command (syncs schema without migrations)
- Add ALL required env vars via Railway dashboard
- Explicitly set `PORT=3001` to match Railway's networking config

**Key lesson:** Railway doesn't auto-detect your port. If your app listens on a different port than Railway expects, you get silent 502s.

### Lesson 7: Position Uniqueness

**The bug:** Could accidentally create duplicate positions for the same asset in the same storage location.

**The fix:** Add a composite unique constraint in Prisma:

```prisma
model Position {
  // ... fields ...
  @@unique([userId, assetId, storageType, storageLocation])
}
```

This enforces at the database level that you can't have two BTC positions on Binance—they must be merged or in different locations.

### Lesson 7: Environment Variables Pointing to Wrong Backend

**The bug:** Import feature worked locally but failed on production with CORS errors. Console showed requests going to `poker-api-production-2770.up.railway.app` instead of the correct backend.

**The investigation:** The Vercel dashboard had a `VITE_API_URL` environment variable accidentally set to a different project's Railway backend (from a previous deployment experiment).

**The fix:** Deleted the `VITE_API_URL` env var from Vercel. The frontend code defaults to `/api` which uses Vercel rewrites (configured in `vercel.json`) to proxy to the correct Railway backend.

**Key lesson:** When debugging CORS errors or wrong API calls, always check environment variables in your hosting provider's dashboard. Build-time env vars (like `VITE_*`) get baked into the JavaScript bundle, so you need to redeploy after changing them.

### Lesson 8: WebSocket URL Hardcoded to Localhost

**The bug:** WebSocket connection status showed "Offline" on production even though the backend was running with Socket.io.

**The investigation:** The `useWebSocket.ts` hook had a fallback URL that always defaulted to `'http://localhost:3001'`:

```typescript
// Before (broken)
const socketUrl = import.meta.env.VITE_API_URL || 'http://localhost:3001';
```

In production, `VITE_API_URL` was undefined (intentionally, per Lesson 7), so it connected to localhost, which doesn't exist in the browser.

**The fix:** Use `window.location.origin` in production:

```typescript
// After (works)
const apiBase = import.meta.env.DEV ? 'http://localhost:3001' : window.location.origin;
```

In production, this connects to `https://foliobuddy.xyz`, and Vercel's rewrites route `/socket.io/*` to the Coolify backend.

### Lesson 9: Infinite Spinner on Import Errors

**The bug:** When importing positions on production, if an error occurred during the fetch of existing assets, the import button would spin forever.

**The investigation:** The `handleImport` function set `setImporting(true)` but the `setImporting(false)` was only in a finally block INSIDE the try-catch for individual positions—not wrapping the outer `api.getAssets()` call:

```typescript
// Before (broken)
const handleImport = async () => {
  setImporting(true);
  const existingAssets = await api.getAssets(); // <- If this throws, setImporting(false) never runs!
  // ... rest of function
};
```

**The fix:** Wrap the entire import logic in try-catch-finally:

```typescript
// After (works)
const handleImport = async () => {
  setImporting(true);
  try {
    const existingAssets = await api.getAssets();
    // ... rest of function
  } catch (e) {
    setParseError(e instanceof Error ? e.message : 'Import failed - please try again');
  } finally {
    setImporting(false); // Always resets spinner
  }
};
```

**Key lesson:** Any async function that sets loading state MUST have that state reset in a `finally` block that wraps ALL the async code, not just some of it.

### Lesson 10: A Demo Route Can Secretly Leak Into Production

**The bug:** I added a handy `/dev/demo` route so I could inspect the authenticated UI without signing in. It worked locally, but there was a subtle trap: the demo module was imported normally from `App.tsx`, so Vite still bundled all the fake positions, trades, and snapshots into the production JavaScript.

**Why that matters:** The fake data wasn't writing into the real database, but it _was_ polluting the production bundle. That's the frontend equivalent of keeping a movie set behind a real storefront wall. Customers can't walk onto the set, but you're still paying to ship the props.

**The fix:** Make the route truly dev-only:

- Lazy-load the demo module only when `import.meta.env.DEV` is true
- Keep the mocked API responses inside that module
- Install the `fetch` mock only while the demo route is mounted, then restore the original `fetch` on cleanup

**Key lesson:** "Dev-only behavior" is not a comment, it's a bundling decision. If you `import` a file in the normal app entry, assume production may ship it.

**Follow-up gotcha:** The demo fetch mock originally matched only `/api/*`. Once the frontend was configured to call `/api/v1/*`, demo mode looked mounted but empty: seeded positions disappeared, health fell through to the real backend, and the Dashboard showed "DB Down". The mock now normalizes `/api/v1` back to `/api` before matching routes and waits to render child routes until the mock is installed, so React Query cannot cache empty real-backend responses first. A demo harness should mirror the same API base paths the real client can produce, or it becomes a beautiful little stage with nobody on it.

### Lesson 11: Record IDs Are Not Authorization

**The bug:** Some write routes checked ownership on reads but trusted raw `id` on update/delete. That means if a logged-in user ever got hold of another record's ID, the mutation path could target the wrong person's data.

**The fix:** Scope every protected mutation by both `id` and `userId`. For example:

```typescript
await prisma.position.deleteMany({
  where: {
    id: req.params.id,
    userId: req.userId!,
  },
});
```

It feels slightly more verbose, but it's the right kind of boring.

**Key lesson:** An ID tells you _what_ row to touch. It does not tell you _who is allowed_ to touch it.

### Lesson 12: WebSocket CORS Should Be as Strict as REST CORS

**The bug:** The WebSocket server used `origin.startsWith(allowedOrigin)`. That sounds innocent until you remember that `https://goodsite.com.evil.com` also starts with `https://goodsite.com`.

**The fix:** Exact origin matching, same as the Express CORS middleware.

```typescript
if (allowedOrigins.some((allowed) => origin === allowed || allowed === '*')) {
  return callback(null, true);
}
```

**Key lesson:** Real-time code is still network perimeter code. Treat it with the same suspicion as your REST API.

### Lesson 10: CoinGecko Rate Limiting During Bulk Import

**The bug:** Importing multiple positions was extremely slow (2+ seconds per position), making bulk imports take minutes.

**The investigation:** When creating assets from CoinGecko search results, the `createAssetFromCoinGecko` endpoint fetched the current price from the CoinGecko API. With 2.1-second rate limiting per request, importing 10 positions took 20+ seconds.

**The fix:** Added `skipPriceFetch` option to the endpoint:

```typescript
// Backend: routes/assets.ts
const { coingeckoId, symbol, name, category, skipPriceFetch } = req.body;
let currentPriceUsd = null;
if (!skipPriceFetch) {
  currentPriceUsd = await priceService.getPrice(coingeckoId);
}
```

```typescript
// Frontend: ImportPositionsDialog.tsx
asset = await api.createAssetFromCoinGecko({
  coingeckoId: pos.asset.coingeckoId,
  symbol: pos.asset.symbol,
  name: pos.asset.name,
  category: pos.asset.category,
  skipPriceFetch: true, // Skip price fetch - scheduler updates prices within 1 minute
});
```

**Key lesson:** Background jobs exist for a reason. If a scheduler is already fetching prices every minute, don't duplicate that work during user-facing operations. The tradeoff (60-second delay for new asset prices) is far better than blocking the UI.

### Lesson 11: Vercel Doesn't Proxy WebSockets to External Backends

**The bug:** WebSocket showed "Offline" on production even though the backend was running with Socket.io.

**The investigation:** We had configured Vercel rewrites to proxy `/socket.io/*` to Railway:

```json
{ "source": "/socket.io/:path*", "destination": "https://railway-backend.app/socket.io/:path*" }
```

But when testing, the rewrite returned `index.html` instead of proxying. Vercel rewrites work for HTTP requests, but **WebSocket protocol upgrades to external destinations are not supported**.

**The fix:** Connect directly to the Railway backend for WebSocket connections:

```typescript
// useWebSocket.ts
const RAILWAY_BACKEND = 'https://old-backend.example.com';
const apiBase = import.meta.env.DEV ? 'http://localhost:3001' : RAILWAY_BACKEND;
```

Also had to ensure `ALLOWED_ORIGINS` on Railway included the Vercel frontend URL for CORS to work.

**Key lesson:** Vercel's rewrites are HTTP-only. For WebSocket connections to external backends, connect directly and configure CORS on the backend. This is a common pattern—HTTP APIs go through the proxy, WebSockets connect directly.

### Lesson 12: Prisma `db push` Doesn't Drop Database Constraints

**The bug:** Import feature failed with "A record with this value already exists" even after removing the `@@unique` constraint from schema.prisma.

**The context:** The Position model originally had a unique constraint to prevent duplicate positions:

```prisma
@@unique([userId, assetId, storageType, storageLocation])
```

When the user wanted to track multiple positions of the same asset (e.g., two BTC purchases at different prices), we removed this constraint. But deployments kept failing.

**The investigation:**

1. Removed `@@unique` from schema.prisma ✓
2. Ran `prisma db push --accept-data-loss` ✓
3. Import still failed with unique constraint error ✗

Turns out, `prisma db push` only **adds** constraints and **modifies** columns—it doesn't **drop** existing database constraints. The constraint was still in PostgreSQL even though it was gone from the schema.

**The fix:** Drop the constraint explicitly using raw SQL on server startup:

```typescript
// index.ts - server startup
await prisma.$executeRawUnsafe(`
  ALTER TABLE "Position" DROP CONSTRAINT IF EXISTS "Position_userId_assetId_storageType_storageLocation_key"
`);
```

Also added a diagnostic endpoint `/admin/drop-position-constraint` for debugging constraint issues.

**Bonus bug:** The TypeScript build failed because `importExcel.ts` and `seed.ts` still used `prisma.position.upsert()` with the compound unique key. When you remove a `@@unique` constraint, you must also update any code that relies on it for upserts.

**Key lesson:** Database schema changes in Prisma are not always bidirectional. Adding constraints via `db push` works, but removing them requires manual SQL. Always verify constraint changes directly in the database, not just in your schema file.

### Lesson 13: Vercel Root Directory for Monorepos

**The bug:** Vercel deployments started failing with "No Output Directory named 'dist' found after the Build completed" even though the build logs showed the dist folder was created successfully.

**The context:** This is a monorepo with `packages/frontend` and `packages/backend`. Vercel was configured to build the frontend, but the Root Directory setting was empty (pointing to the repository root).

**The investigation:**

1. Build logs showed `vite build` completed successfully: `✓ built in 7.20s`
2. Build logs showed dist files created: `dist/index.html`, `dist/assets/index-*.js`
3. But Vercel reported: "No Output Directory named 'dist' found"

The issue: When Root Directory is empty, Vercel runs commands at the repo root. The monorepo's `npm run build` triggers the workspace build, which creates `packages/frontend/dist`. But Vercel was looking for `dist` at the repo root—not inside the frontend package.

**The fix:** Set the Root Directory to `packages/frontend` in Vercel's Build and Deployment settings:

- Go to Project Settings → Build and Deployment
- Set Root Directory to `packages/frontend`
- Redeploy

Now Vercel runs `npm run build` from inside `packages/frontend`, the dist folder appears exactly where Vercel expects it, and deployments succeed.

**Key lesson:** In a monorepo, always configure the Root Directory in Vercel to point to the specific package you're deploying. The vercel.json in that package directory will be used, and paths (like `outputDirectory: "dist"`) will be relative to that root. This is a common gotcha—the build succeeds but Vercel can't find the output because it's looking in the wrong place.

### Lesson 14: Database Migration — Always Check the Actual Production DATABASE_URL

**The task:** Migrate the database from a managed service to self-hosted Postgres on DigitalOcean/Coolify.

**The assumption:** Production was using Neon serverless Postgres (matching the local `.env`).

**The reality:** Production `DATABASE_URL` on Railway pointed to Railway's own internal Postgres (`postgres.railway.internal:5432/railway`), not Neon at all. The local `.env` had the Neon URL, but production had a completely different database.

**What almost went wrong:** We dumped data from Neon (1.3MB) and imported it into Coolify. If we hadn't checked the Railway variables, we would have deployed with stale dev data instead of the real production data (8.7MB).

**The fix:** Always check the actual `DATABASE_URL` in your hosting provider's dashboard before migrating. Don't assume it matches your local `.env`.

**Key lesson:** Local environment and production environment can drift silently. When doing database migrations, verify the **actual** production connection string, not what you think it is.

### Lesson 15: CORS Origin Validation Vulnerability

**The bug (security):** CORS was configured with `origin.startsWith(allowed)`, which allowed malicious subdomains to pass CORS checks.

**The risk:** An attacker could create `evil-myapp.vercel.app` which would match `myapp.vercel.app` because of the prefix check. This would allow cross-origin requests from malicious domains.

**The fix:** Use exact string matching:

```typescript
// Before (vulnerable)
if (allowedOrigins.some(allowed => origin.startsWith(allowed) || allowed === '*'))

// After (secure)
if (allowedOrigins.some(allowed => origin === allowed || allowed === '*'))
```

**Key lesson:** Never use prefix matching for security boundaries. CORS origin validation must be exact. If you need wildcard subdomains, use explicit patterns like `*.myapp.com` with proper regex matching.

### Lesson 17: Duplicate Section Headers from Nested Grouping

**The bug:** Portfolio table showed "Crypto" and "Stables" headers twice — once from the parent page (`Portfolio.tsx` via `CollapsibleCard`) and again from `PositionTable` which also split by the same category.

**The investigation:** `Portfolio.tsx` already filters positions into Crypto/Stables sections using `SECTION_CONFIG` and passes each group to `PositionTable`. When `PositionTable` was updated to also group by Crypto/Stables (with CEX/Onchain sub-groups inside), it created a duplicate hierarchy.

**The fix:** Keep each component responsible for one level of grouping only:

- `Portfolio.tsx` → groups by asset type (Crypto/Stables) with `CollapsibleCard`
- `PositionTable` → groups by storage type (CEX/Onchain) as sub-sections

Enhanced `CollapsibleCard` with `icon` and `accentColor` props so the parent page controls the visual differentiation.

**Key lesson:** Before adding grouping logic to a child component, check what the parent is already doing. Component boundaries should align with grouping boundaries — one level of hierarchy per component.

### Lesson 18: Benchmark Chart Lines Disappearing on Time Period Change

**The bug:** BTC/ETH benchmark lines on the "Portfolio % vs Benchmarks" chart would disappear when switching between time periods (e.g., 1M → 1Y).

**The investigation:** CoinGecko returns historical price data starting from a different date than the portfolio snapshots. The `mergeAdditionalBenchmark` function normalized benchmark prices using the first CoinGecko price (`benchmarkData.data[0].price`) as the baseline. But this price was from before the portfolio data started, so the normalized percentage was offset from the portfolio's 0% starting point — pushing the benchmark line outside the visible Y-axis range.

Additionally, timestamp matching used a hardcoded 24-hour threshold, but CoinGecko switches from hourly to daily granularity at 90+ days, causing gaps.

**The fix:**

1. Normalize benchmark prices from the price **at the first portfolio timestamp**, not the first CoinGecko price
2. Use binary search (`findClosestPrice`) instead of O(n\*m) brute force
3. Dynamic threshold (3x average data spacing, minimum 48 hours) instead of hardcoded 24 hours
4. Added `connectNulls` to Recharts `Line` components to draw through undefined gaps

**Key lesson:** When merging two time series with different start dates and granularities, always normalize relative to their common starting point. And use adaptive thresholds — hardcoded time windows break when data granularity changes.

### Lesson 16: Exposed Admin Endpoint

**The bug (security):** The `/admin/drop-position-constraint` endpoint had no authentication, meaning anyone could execute database modifications.

**The investigation:** This endpoint was added as a debugging tool during development (Lesson 12) but was left in production code without auth protection.

**The fix:** Removed the endpoint entirely. The same constraint-dropping code already runs on server startup, making the admin endpoint redundant. For future admin tools, always use authentication middleware.

**Key lesson:** Development debugging tools must be removed or secured before production. If you need admin endpoints, protect them with authentication AND authorization (not just "is logged in" but "is admin").

### Lesson 19: Frontend .env Silently Hitting Production Backend

**The bug:** New `custodyOf` field was being sent in API requests but positions appeared without custody tracking — they showed up in the normal Crypto section instead of the separate custody section.

**The investigation:** The backend migration added the `custodyOf` column to the local database. But the frontend's `.env` had `VITE_API_URL` pointing at the **production** Railway backend (for "frontend-only dev" convenience). Production didn't have the migration yet, so Prisma silently ignored the unknown field — positions were created without `custodyOf`.

**The fix:** Changed `VITE_API_URL` back to `http://localhost:4001/api` and restarted Vite. Positions immediately started saving `custodyOf` correctly.

**Key lesson:** When developing features that require database schema changes, always verify your frontend is actually hitting the local backend (which has the migration), not production. The "frontend-only dev" mode (pointing at prod) is great for UI work but will silently swallow new fields that don't exist in the production schema yet.

### Lesson 20: Coolify Deploy ≠ Restart, and Never Manually ALTER Before Migrate

**The bug:** After migrating from Railway to Coolify, new backend features weren't appearing on the live site. The `custodyOf` field was sent by the frontend but the backend ignored it — positions always landed in the normal Crypto/Stables sections.

**The investigation (multi-layered):**

1. **Railway was dead** — the free trial had expired, returning 502. But the backend was alive on Coolify via sslip.io. FORET.md still said Railway.
2. **The container was 9 days old** — built from commit `1393d3c`, before the custody feature existed. Coolify "Redeploy" was doing a **restart** (same old image), not a **deploy** (rebuild from source).
3. **Manual ALTER TABLE backfired** — to speed things up, we ran `ALTER TABLE "Position" ADD COLUMN "custodyOf" TEXT` directly on the database. The column was added, but when Coolify finally did a real deploy, `prisma migrate deploy` found the column already existed and marked the migration as **failed**. This blocked the container from starting entirely (P3009 error).
4. **The container crash loop** — every restart attempt ran `prisma migrate deploy`, hit the failed migration, and exited. The site showed "Bad Gateway".

**The fix:**

1. Marked the failed migration as applied: `UPDATE _prisma_migrations SET finished_at = now(), logs = NULL WHERE migration_name = '...' AND finished_at IS NULL`
2. Triggered a fresh deploy in Coolify (not restart)
3. Container started cleanly, Prisma client included `custodyOf`, feature worked

**Key lessons:**

- **Coolify Restart ≠ Deploy.** Restart reuses the old Docker image. Deploy rebuilds from source. Always use Deploy for code changes.
- **Never manually ALTER a column that has a pending Prisma migration.** If you must, also mark the migration as applied in `_prisma_migrations`, or use `IF NOT EXISTS` in the migration SQL.
- **Keep deployment docs accurate.** When you switch hosting providers, update FORET.md immediately. Stale docs waste hours.
- **DigitalOcean cloud firewall is separate from ufw.** Both must allow a port for external access. Use `doctl compute firewall add-rules` for the cloud firewall.

### Lesson 21: Duplicated UI Blocks Hide Bugs and Drift

**The problem:** The custody checkbox UI in `PositionForm.tsx` was copy-pasted for create mode and edit mode (~80 lines each). They differed only in `id` attribute and a description paragraph. Any future change would need to be applied in two places — a classic maintenance trap.

**The fix:** Extracted a `CustodyCheckbox` component with a `showDescription` prop. Both modes now use the same component. During the extraction, we also found:

1. **Memo staleness** — `custodyNameOptions` read from localStorage inside `useMemo` but only depended on `existingCustodyNames` from props. A freshly saved name wouldn't appear in the dropdown until React Query refetched positions. Fixed with a `custodyNamesVersion` state counter.
2. **Edit-mode custody clearing bug** — unchecking custody in edit mode sent `custodyOf: undefined`, which Prisma silently skipped (leaving custody intact). Fixed by sending `''` (empty string) which the backend converts to `null`.
3. **Schema inconsistency** — `createPositionSchema` used `z.string().optional()` while `bulkImportPositionSchema` used `z.string().nullable().optional()`. Aligned to nullable for both.

**Key lesson:** When you find duplicated UI, extract it immediately. The extraction process itself often reveals subtle bugs hiding in the copy-paste divergence.

### Lesson 22: .env.local Silently Overrides .env in Vite

**The bug:** Frontend showed "DB Down" banner even though the backend was running fine on port 4001.

**The investigation:** Backend health check at `http://localhost:4001/health` returned OK. But the browser console showed requests going to `http://localhost:3001/api` — a port that nothing was listening on. The `.env` file had the correct `VITE_API_URL=http://localhost:4001/api`, so where was 3001 coming from?

**The root cause:** `.env.local` existed with `VITE_API_URL=http://localhost:3001/api` from a previous setup. Vite loads `.env.local` with higher priority than `.env`, silently overriding the value.

**The fix:** Updated `.env.local` to use port 4001. Restarted the Vite dev server (env changes require restart).

**Key lesson:** When debugging "wrong URL" or "DB Down" errors in Vite, always check `.env.local` first — it overrides `.env` with no warning. The priority order is: `.env.local` > `.env.[mode]` > `.env`.

### Lesson 23: Hardcoded Colors and `as const` in Chart Color Arrays

**The bug:** After centralizing chart colors into `chartColors.ts`, TypeScript refused to compile — `readonly` tuple not assignable to `string[]`.

**The root cause:** Using `as const` on color arrays makes them `readonly` tuples, but Recharts and utility functions expect mutable `string[]`. The fix: type the exports as `string[]` instead of using `as const` for arrays (keep `as const` only for objects like `BRAND_COLORS`).

**The pattern:** When centralizing constants that will be passed to third-party libraries, use explicit type annotations instead of `as const` inference. SVG/Recharts attributes also require JSX curly braces for variable references (`stopColor={COLOR}` not `stopColor=COLOR`) — easy to miss during search-and-replace.

### Lesson 24: Mock Analytics Drift From Visible Rows

**The bug:** The demo trade rows had a huge SOL loss, but the mocked `TradeAnalytics.worstTrade` still pointed at a much smaller older loss. The page looked like it was lying even though the table data was right.

**The fix:** Keep demo analytics fixtures synchronized with the rows they summarize, especially when `TradeStatsCard` renders backend/mock `bestTrade` and `worstTrade` directly. If a callout can be derived cheaply from visible rows, prefer deriving it; otherwise treat mock analytics like a contract that needs updating whenever seed trades change.

---

### React Fragment Keys — `<>` can't hold them

In `SnapshotTable`, a map returned `<>...</>` with `key` on the inner `<TableRow>`. React can't use a key on a fragment shorthand, so the "outer" element for list reconciliation became the first child. When a second sibling (expanded positions row) was added conditionally, React had to re-mount things more than needed.

**The fix:** Import `Fragment` from React and use `<Fragment key={id}>` explicitly. Remove redundant keys from children — the outer Fragment is the keyed element now. Classic lint rule, easy to miss when you're writing inline expanders.

---

### Default Payload Limits are Generous — Tighten Them

Express-default JSON limit is 100kb, but we'd bumped it to 10mb during early import development and never walked it back. 10mb is a DoS vector — a single request can chew through memory. Tightened to 1mb: bulk imports of positions/trades/snapshots are well under that, and if a legitimate import ever 413s, the fix is to raise the constant deliberately rather than leave the ceiling open.

**The pattern:** Audit "temporary development knobs" periodically — generous limits meant for your local workflow become production security issues if forgotten.

---

### Env Var Drift Is Silent Until the Backing Code Moves

**The outage:** Prod dashboard suddenly showed "No data for YTD period". Backend `/health` was green, API docs were green, but `https://foliobuddy.xyz/api/v1/health/db` returned 404.

**The root cause:** `VITE_API_URL` in Vercel had been set to `/api` months ago. This worked fine because the backend mounted routes at both `/api/*` and `/api/v1/*`. When commit `8e3d09c` removed the legacy `/api/*` mount, the frontend started calling `/api/positions` — which the rewrite forwarded to `api.foliobuddy.xyz/api/positions` — 404. The frontend had no way to surface the mismatch; it just saw empty arrays and rendered empty states.

**The fix:** `vercel env rm VITE_API_URL && printf "/api/v1" | vercel env add`. Then `vercel deploy --prod`.

**The pattern:** Any env var the code doesn't re-validate on boot becomes a silent landmine when the code it points to changes. Three takeaways:

1. Don't leave partial paths in env vars (`/api`) — use the full resolved path the frontend will actually call (`/api/v1`). Ambiguity lets you silently point at a stale shape.
2. `DEPLOYMENT.md` now documents every prod env var as a source of truth, so dashboard-vs-code drift is visible in git history. Update it in the same commit as the dashboard change.
3. The post-deploy smoke check `curl https://foliobuddy.xyz/api/v1/health/db` exercises the full chain (Vercel edge → rewrite → backend → DB). Hitting `api.foliobuddy.xyz` direct would have hidden this — it was the rewrite pointing at the wrong path, not the backend.

---

### `echo` vs `printf` When Piping to `vercel env add`

Three different env vars in Vercel had trailing `\n` characters because they were set with `echo "value" | vercel env add`. `echo` appends a newline. Vercel stores the whole string including the newline. The stored value is still truthy, which is what made this insidious — `if (VITE_WS_BACKEND_URL)` passes, URL construction returns `https://api.foliobuddy.xyz\n`, and fetch throws a network error that looks identical to "backend is down".

**The fix:** Always use `printf` (no trailing newline):

```bash
printf "/api/v1" | vercel env add VITE_API_URL production
```

**The pattern:** When piping into any CLI that stores raw input, assume the newline matters. Works the same class for Coolify's UI if you paste values copied from a terminal that includes the trailing `\n`.

---

### Workspace Deps: Local Hoisting Masks Missing Declarations

**The bug:** After renaming `@pa-portfolio/shared` to `@foliobuddy/shared`, Vercel builds failed with `Cannot find module '@foliobuddy/shared'` — but local `npm run build` in `packages/frontend` worked fine.

**The root cause:** npm workspaces hoists workspace packages into the root `node_modules` by default, so TypeScript's module resolution finds `@foliobuddy/shared` via upward traversal even if the frontend's `package.json` doesn't declare it. Vercel's `npm ci` is stricter about workspace dependency graphs — if a consumer package imports a workspace dep that isn't declared, the build rejects it.

**The fix:** Add the explicit dep in `packages/frontend/package.json`:

```json
"dependencies": {
  "@foliobuddy/shared": "*"
}
```

**The safety net:** A new CI step catches this class of bug before Vercel does:

```yaml
- name: Verify workspace deps are declared
  run: npm ls --workspaces --depth=0
```

**The pattern:** "Works locally, fails on Vercel" is almost always about resolution assumptions. Local `npm install` and local `tsc` are _both_ forgiving in ways production environments aren't. Anything that relies on root `node_modules` hoisting, dev-only type overrides, or un-cleaned build caches is a candidate. Lock them down with a CI check instead of discovering them at deploy time.

### "Monorepo" Doesn't Mean "Shared Everywhere" — The Backend Docker Trap

**The bug:** During a /simplify pass I moved domain enums and constants (`AssetCategory`, `StorageType`, `USD_SGD_FALLBACK_RATE`, the `categoryGroup()` helper, etc.) from `packages/backend/src/lib/constants.ts` into `@foliobuddy/shared`, so the frontend wouldn't have to duplicate them. Backend `tsc --noEmit` passed, frontend typechecked clean, all 84 backend tests still green. Looked perfect. Was about to commit.

**The catch:** `packages/backend/Dockerfile` is the trap. It doesn't COPY the monorepo root — it `COPY package*.json ./` from the backend directory, then `npm install`. Inside the container there's no root `package.json`, no `packages/shared/` folder, nothing for npm workspaces to resolve. The compiled `dist/index.js` would still contain `from '@foliobuddy/shared'`, and Node at runtime would have no way to resolve it. Production would have crashed on the first import.

**The fix:** Revert the backend changes. Keep `@foliobuddy/shared` exporting the canonical enums for the frontend. Leave `packages/backend/src/lib/constants.ts` with its own copy and a header comment marking the intentional duplication. Sync manually when adding new domain enums.

**The lesson:** TypeScript typechecks resolve modules differently from Node at runtime. `tsc --noEmit` will happily follow the `types` field in a workspace package's `package.json` — even if that points to a `.ts` file Node could never execute. Local dev hides this because `tsx` (the watch runner) handles `.ts` mains fine. The crash window is the production Docker container.

The deeper lesson: "shared package" is not a property of the repo, it's a property of every consumer's build/deploy pipeline. Vercel pulls the whole repo, so frontend can share via shared. The backend's Dockerfile is package-isolated, so it cannot. The right question isn't "can these packages share types?" — it's "does every consumer's build context include the shared code?". If the answer is no, you have three choices: widen the Docker context, bundle shared in via a build step (esbuild/tsup), or duplicate. We chose duplication because the values rarely change and the alternatives all add operational complexity for a small DRY win.

**Catch-it-earlier idea:** A CI step that does `cd packages/backend && docker build .` would have caught this. We don't run it today because Docker-in-CI is slow and Coolify rebuilds anyway. The README and `CLAUDE.md` Gotchas now flag the trap in writing — second-best defense.

---

### Uptime as a Git-Committed Workflow

Rather than sign up for UptimeRobot (free tier requires an email address and a third-party with a questionable breach history), a GitHub Actions cron is sufficient for a personal tool. `.github/workflows/uptime.yml` runs every 10 minutes, hits `https://foliobuddy.xyz/api/v1/health/db` (full chain — Vercel edge → rewrite → backend → DB), and fails the job on non-200. GitHub's default workflow-failure emails go to the repo owner.

**The tradeoff:** GitHub may delay scheduled runs up to 15 min during heavy load, so real detection latency is closer to 10–25 min. Fine for a portfolio dashboard; not fine for sub-minute SLA monitoring. If a tighter interval ever matters, that's the point to graduate to a paid monitoring service — not before.

**Bonus:** The workflow lives in git, so the monitor itself is version-controlled, code-reviewable, and survives the monitoring provider going out of business.

---

### Edit Mode Currency Must Follow the Asset, Not the Storage Format

**The bug:** After adding SGD support for single-equity create, editing an SG stock (e.g. D05.SI) still displayed "Total Cost (USD)" with the raw USD number. Users entering a correction in what they thought was SGD would overwrite the stored cost with the wrong value.

**The root cause:** `costCurrency` had an `if (isEditing) return 'USD'` early return — a conservative shortcut to avoid the round-trip conversion problem. But correctness beats caution here: the display currency should always follow `asset.nativeCurrency`, regardless of edit/create mode.

**The fix:** Remove the early return and add a one-shot `useEffect` that converts the stored USD cost to SGD for display, gated on `portfolioSummary` being loaded (so the FX rate is real, not the 1.35 fallback). Submit path converts back to USD. Delta mode (Add/Reduce) follows the same currency convention.

**The pattern:** When a value is stored in a canonical unit (USD) but entered in a user-facing unit (SGD), the conversion layer must be symmetric — display and submit must use the _same rate at the same moment_. Using a fallback rate on mount and the real rate on save is how silent cost-basis drift gets introduced.

---

### Copy/Paste Round-Trip Needs to Carry Provider Wiring, Not Just Identity

**The bug:** A user could copy an equity position to JSON, paste it into the bulk import form, and see the row appear in the portfolio. But the new position would never show a market value — prices stayed `null` forever.

**The root cause:** The copy format only included `asset.{coingeckoId, symbol, name, category}`. For a coin, that's enough (CoinGecko price jobs key off `coingeckoId`). For an equity, the price scheduler needs `priceProvider: 'yahoo'` and `providerAssetId` (the Yahoo ticker). The bulk import endpoint was creating bare Asset rows without those fields, so Yahoo's scheduler had nothing to query.

**The fix:** Include `priceProvider`, `providerAssetId`, `nativeCurrency`, `exchange` in the copy format for non-coingecko assets. Backend bulk schema accepts these as optional; defaults to `yahoo` for EQUITY and `manual` for UNIT_TRUST when missing. Re-import of an existing symbol still wins (matched by symbol in the assetMap; since the StablecoinX fix, only within the row's category group, and a row without a category reuses a ticker only when one group holds it).

**The pattern:** A copy/paste feature that only preserves "what the thing is" (symbol + category) but not "how to price it" (provider + provider ID) is quietly lossy — it looks like it worked until a price refresh later when the user notices the row is frozen. When designing portable data formats, include every field needed for the receiving system to fully reconstitute behavior, not just identity.

---

### Yahoo's Search API Geolocates by Source IP — Even With `region=US`

**The bug:** Searching "EWY" (iShares MSCI South Korea ETF, NYSE Arca) from the live app returned only Santiago Stock Exchange cross-listings (`EWY.SN`, `EWYCL.SN`). Searching "QQQ" returned nothing. Both are canonical US ETFs.

**The investigation path:** First I assumed it was a `quoteType` filter — our code allowed only `'EQUITY'` and ETFs come back as `quoteType: 'ETF'`. Added ETF to the allowlist and ranked primary listings above cross-listings (exact match > no-suffix > prefix > other). Verified locally that Yahoo's raw `/v1/finance/search` endpoint returned `EWY` at the top for my query. Deployed. Still broken. Next hypothesis: passed `region=US&lang=en-US` explicitly to normalize — the `region` parameter controls localization but not IP-based result weighting. Still broken.

**The root cause:** The production host's egress IP was geolocated to Singapore. Yahoo's `/v1/finance/search` endpoint _geolocates the caller IP_ and region-filters results. US ETFs weren't in that region's result set, period — no parameter would change that.

**The fix:** Fall back to a direct `quote()` lookup when the search query looks like a ticker (`/^[A-Z0-9.-]{1,10}$/`) and no exact-symbol match appeared in results. Yahoo's `/v7/finance/quote` endpoint is _not_ IP-filtered — a deterministic symbol like QQQ resolves regardless of caller geography. The script now calls `yahoo.quote(upperQuery)` and, if it returns a valid EQUITY/ETF in a supported currency, prepends a synthetic search result. Covers ~every common case of a user typing a ticker they already know.

**The pattern:** When a third-party search API returns regionally weighted results and you need consistent behavior from any server location, don't try to bully the search endpoint. Use a deterministic lookup endpoint as a fallback for the narrow case that matters (exact symbol match). The two endpoints have different rate-limit pools, different IP filters, and different shapes — pick the right one for the job instead of fighting the wrong one.

---

### Backfilling Historical Snapshots Needs an Audit + Restore-Baseline Pattern, Not In-Place Deltas

**The problem:** I had six equity positions I'd been holding for weeks/months, but just entered them today. Every existing snapshot understated the portfolio by the equity value at the time — so the Dashboard chart showed a vertical cliff on today's date, and the YTD Start (Jan 1 snapshot) was missing ~$213K of holdings, making YTD P&L wildly overstated.

**The naive plan (wrong):** Iterate snapshots, look up each equity's historical price per snapshot date, add `quantity × price` to `totalValueUsd`, upsert `SnapshotPosition` rows. Simple delta math.

**Why that breaks:**

1. **No idempotency.** `SnapshotPosition` has no unique key on `(snapshotId, assetSymbol)`, so Prisma `.upsert()` isn't available. Even with manual delete-then-insert of target rows, pre-purchase _cash placeholders_ (for mid-year buys — e.g. "add $78.5K USD to totalValueUsd before EWY was bought") have no row to detect or subtract. Re-running the script double-adds.
2. **Wrong FX.** `YahooProvider.getHistoricalPrices().priceUsd` converts native prices using the _current_ stored USD/SGD rate, not the per-snapshot rate. For SG-native assets (D05.SI, LIONGLOB) this smears today's FX across months of history and gives the wrong USD attribution.
3. **Stale cached metrics.** Snapshot rows store `dailyReturn`, `weeklyReturn`, `monthlyReturn`, `ytdReturn`, `athValueUsd`, `btcOutperform`, `ethOutperform` — all computed off `totalValueUsd`. Updating totals without recomputing these leaves the History tab showing old percentages.
4. **Allocation drift.** `SnapshotPosition.allocation` is `valueUsd / totalValueUsd × 100`. Inserting new rows without rescaling existing rows breaks the invariant that allocations sum to 100%.

**The correct shape:**

- **Audit first, then apply.** Before any write, dump every affected snapshot's baseline totals + cached metrics + all `SnapshotPosition` rows to `scripts/audit-<iso>.json`. The apply phase computes deltas against the _captured baseline_, not current DB state. Re-running is deterministic regardless of how many times it was run. The audit file doubles as a deterministic rollback artifact (`--rollback <audit.json>` restores every column verbatim).
- **Restore-baseline-then-apply, not add-to-current.** For each snapshot: start from the audit baseline, subtract stale target-row contributions from baseline, compute new contributions, delete-then-insert target rows inside a transaction. Survives re-runs even without unique constraints.
- **Per-snapshot FX.** Use `snapshot.usdSgdRate` for the conversion, falling back to the latest `fxRate` row only when null. Keep SGD-native assets in native form until the conversion point.
- **Recompute cached metrics in a second pass.** After all totals are written, walk snapshots in timestamp order and rewrite `dailyReturn`, `weeklyReturn`, `monthlyReturn`, `ytdReturn`, `athValueUsd`, `btcOutperform`, `ethOutperform` using the same formulas `snapshotService` uses (returns as _percent × 100_; YTD anchor = first snapshot of that calendar year; outperformance = portfolio YTD% − BTC/ETH YTD% from the same anchor). `athValueUsd` is a running max across _all_ snapshots, not just affected ones.
- **Rescale all allocations.** After updating `totalValueUsd`, recompute `allocation` on _every_ `SnapshotPosition` in the affected snapshot — not just the target symbols. Percentages shift because the denominator changed.

**The cutoff.** Use `max(Position.createdAt)` across target positions as the cutoff. Snapshots strictly before cutoff need backfill; snapshots at/after are left alone because the normal snapshot system captured them correctly.

**Cash placeholders for mid-year buys.** For EWY (bought 2026-03-05 with $78.5K USD) and LIONGLOB (bought 2026-02-09 with SGD 100K), pre-purchase snapshots add the cash consideration to `totalValueUsd` _without_ creating a `SnapshotPosition` row — the user held cash at the time, not the security. Keeps totals flat across the purchase date instead of spiking, which is the whole point of the backfill.

**The pattern:** Any script that retroactively modifies time-series data with cached derived fields is really three scripts glued together: (1) capture an authoritative baseline _before_ any mutation, (2) apply changes against that baseline with per-item transactions, (3) recompute all derived/cached fields in a separate pass. Skipping any of the three means you're either destroying your rollback path, double-counting on re-runs, or leaving the UI showing stale numbers that look plausible but aren't.

---

### YTD Anchor Queries Must Be Year-Scoped or They Rot Silently

**The bug (latent):** `portfolioService.getSummary()` used the earliest-ever snapshot as the YTD baseline via `findFirst orderBy: timestamp asc` without a year filter. Works today because the dataset starts in 2026. Will silently pin YTD to a stale 2026 snapshot once 2027 rolls over, and every user will see a nonsensical "+300%" YTD P&L in January.

**The fix:** Scope the query to `timestamp >= Jan 1 UTC of the current year`, computed fresh on every request.

**The pattern:** Time-anchored queries (`earliest`, `latest`, `first of period`) need explicit period bounds. "First snapshot" without a year filter is a time bomb with a calendar-year fuse. Found during the backfill script design by asking "what happens in 8 months?" — worth asking any time you write `orderBy timestamp asc` without a `where` filter on the date range.

---

### The Equity Sub-Type Labels Were Telling Users the Wrong Story

**The UX bug:** The Equities form had sub-type toggles "Single" and "Fund-level." A user tried to add EWY (iShares MSCI South Korea ETF) and intuitively picked "Fund-level" because it's a fund. Wrong — Fund-level meant _unit trust_ (open-ended, NAV-based, PDF-ingested). ETFs trade on exchanges with tickers and live market prices, so they belong under "Single," which is what you'd never guess from the label.

**The fix:** Renamed "Single" → "Stock / ETF" and "Fund-level" → "Unit Trust." Enum values (`equityMode === 'single' | 'fund'`, `asset.category === 'EQUITY' | 'UNIT_TRUST'`) unchanged — labels only.

**The pattern:** "Single" was shorthand that made sense to the developer (single ticker = one instrument) but projected the wrong taxonomy to the user (single vs. fund = individual stock vs. ETF/fund of funds). When you find yourself writing help-tooltip copy that redefines a label, the label is wrong — rename, don't caption. Generic abstract terms ("single," "basic," "standard") almost always lose to concrete terms the user already uses ("stock," "ETF," "unit trust").

### Rank Performers by Dollars, Not Percent

**The UX bug:** Top Performers on the Dashboard had D05.SI in rank 1 at +200.71% / +$10,027, while HYPE sat in rank 4 despite being up +$62,542. Worst Performers had the symmetric issue — tiny positions down 90% outranked a real loss of −$20K on BTC. The list was sorted by `unrealizedPnLPct`, which rewards small-sample swings over actual P&L.

**The fix:** One-line Prisma change in `portfolioService.getTopPerformers` / `getWorstPerformers` — `orderBy: { unrealizedPnLPct }` → `orderBy: { unrealizedPnL }`. Top = desc, Worst = asc.

**The pattern:** "Top" on a portfolio dashboard should answer _"what moved my net worth?"_, not _"what had the biggest % move?"_. Percent is about volatility of the position; dollars are about impact on the portfolio. The `%` and `$` columns both still show in the card — the sort key is the editorial decision, and for a net-worth dashboard the answer is dollars. Whenever a ranked list surfaces %-based records for entries that have tiny dollar magnitude, the ranking is asking the wrong question.

### Dev Server Port Gotchas: Orphaned tsx-watch Children and Fallback-Port CORS

**The ops bug, part 1:** Restarted the backend between sessions by killing the npm wrapper. A later session ran `npm run dev` → `EADDRINUSE` on 4001, frontend fell back from 4000 to 4002. `TaskStop` on the wrapper doesn't reach the tsx-watch child (which is the actual Node process bound to 4001); it just stops the npm parent. To free the port you have to `netstat -ano | grep :4001 | awk '{print $5}'` to find the child PID and kill it directly.

**The ops bug, part 2:** Once the frontend is on a non-default port like 4002, every API call fails CORS because `ALLOWED_ORIGINS` is hardcoded to `http://localhost:4000`. The browser sees `net::ERR_FAILED` on every `/api/v1/*` endpoint, the DB-down banner lights up, and the dashboard looks broken even though the backend is healthy. The failure mode looks like "app is down" when it's really "CORS is shaped for one port."

**The pattern:** For any long-running dev script spawned through a parent (npm, pnpm, yarn, tsx watch, nodemon, vite), the process that holds the port is the grandchild, not the thing you started. TaskStop / Ctrl-C on the parent leaves the grandchild as an orphan listener. Standard fix: kill by PID from `netstat` output, don't rely on wrapper teardown. And CORS allowlists should include the fallback ports Vite will auto-pick (4000 → 4001 → 4002 …) — or at minimum 4000 and 4002, since 4001 collides with the backend and is always skipped anyway.

### Stale-Device Duplicate Work: Pull Before You Edit, Reset If You Diverge

**The bug:** Pulled `main` after working on a feature locally for one session, then continuing on a different device for four days. `git pull` errored — divergent branches, 4 local commits ahead and 46 remote commits ahead. Local commits added EQUITY / UNIT_TRUST / Yahoo / asset routes / unit-trust frontend support. Remote had landed the same four features with different field names (`priceProvider` vs `priceSource`, plus `providerAssetId`, `nativeCurrency`, `exchange`, `factsheetUrl`, `isin`) and 30+ follow-up commits building on its design (PDF import, NAV display, ETF search bug fixes, custody refinements, dashboard ranking).

**The diagnosis:** Compared local commit subjects against remote ones — every local commit had a remote counterpart with a richer implementation. Schema diff confirmed: same conceptual feature, two different shapes. Rebase would have meant resolving conflicts on every file in both directions, then merging two designs into a Frankenstein where neither side's invariants held.

**The fix:** Hard reset to remote, abandon the 4 local commits. Safety net: `git format-patch origin/main..main -o /tmp/<repo>-local-commits-backup/` saves each commit as an applyable `.patch` before the reset, and `git stash show -u -p > /tmp/<repo>-pre-reset-stash.patch` saves the stash. Then `git reset --hard origin/main && git stash drop`. Actual unique work in the abandoned set was tiny (one helper function not present in remote) — re-implemented as a fresh commit on top.

**The pattern:** Multi-device sync drift creates duplicate work when both devices independently implement the same feature with different shapes. Three rules out of this:

1. **Always pull before editing on a stale device.** The workspace CLAUDE.md already says this — running `cws` (or any sync script) before any config or feature work prevents the duplicate-implementation scenario entirely.
2. **When you discover divergence, inspect before reconciling.** A blind rebase or merge of two implementations of the same feature is almost always wrong. Diff the commit subjects against each other; if the topics overlap, the remote (more-recently-shipped) design usually wins because it has follow-up work attached.
3. **Save patch backups before destructive reset.** `git format-patch` for the commits, `git stash show -u -p` for working-tree state. Costs 5 seconds, lets you re-apply unique work as fresh commits if any of it survives the diff.

### Codex CLI: When `model = "<latest>"` in Config Outpaces the CLI Build

**The bug:** `/codex:review` failed with `The 'gpt-5.5' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.` Ran `brew upgrade codex` (0.121.0 → 0.125.0). Same error.

**The root cause:** `~/.codex/config.toml` had `model = "gpt-5.5"`. Homebrew and npm both ship Codex CLI `0.125.0` (the latest stable), which doesn't recognize `gpt-5.5`. Support landed in the `0.126.0-alpha.X` pre-release series on GitHub Releases (~hours old when this hit) — `brew` doesn't track alphas. Repo evidence: a recent commit titled _"Update bundled OpenAI Docs skill for GPT-5.5"_ in that version range. So the CLI's error message was correct: it really did need a newer build than any package manager was shipping.

**The fix:** One-line config edit, `model = "gpt-5.4"` in `~/.codex/config.toml`. Bump back to `gpt-5.5` once `0.126.0` stable lands in Homebrew. Alternative was downloading the alpha tarball from GitHub and replacing `/opt/homebrew/bin/codex` directly — rejected because (a) brittle pre-release, (b) the next `brew upgrade codex` silently overwrites it back to stable.

**The pattern:** Three independent moving parts here, each with a different release cadence:

1. **The model** itself (released by OpenAI on their schedule).
2. **The CLI binary** that knows about the model (released on Codex's schedule).
3. **The package manager's pin** of that binary (released on Homebrew/npm's schedule, lagging both).

When the model is fresh and the package manager hasn't caught up, a `model = "gpt-X.Y"` setting in config becomes a time bomb. Symptom looks like a CLI bug ("upgrade your CLI"), but the actionable fix is either downgrade the model or install pre-release manually. Useful diagnostic when an LLM/CLI rejects a model name: check `gh release list --repo <vendor>/<cli>` for tags newer than what `brew info <cli>` reports — if there's a gap, the brew formula is the lag, not the CLI.

**Bonus pattern (LLM-specific):** When an LLM's "this doesn't exist" claim conflicts with the user's link to a vendor announcement, defer to the user. Training-data cutoffs and local model caches are stale by definition for new model releases — confidence based on those sources is unreliable for any "what's the latest X" question.

### Parsing PDF Tables: Anchor on the Predictable Block, Not the Visual Layout

**The bug:** Adding an FSMOne unit-trust statement parser. The statement looks like a clean table on screen — Product Name, Price, Payment Method, WAC, Quantity, Investment Amount, P/L, P/L %, Current Market Value — nine columns, neat rows. After `pdf-parse` extracts text the visual layout is gone:

```
Amova
Singapore
Equity SGD
(formerly
Nikko AM)
SGD
5.3036
Cash SGD
5.2663
18,988.66 SGD
100,000.00
SGD
708.26
0.71 SGD
100,708.26
```

The fund name spans five lines. Currency codes appear both inside the name (`Equity SGD`) and as column markers. `Cash` is sometimes a payment method, sometimes part of a fund name (`Cash Plus Fund`). Trying to reconstruct columns by counting tokens-per-row falls apart immediately because PDF text extraction doesn't preserve column boundaries — it interleaves vertically-aligned cells in reading order, which depends on the PDF's layout heuristics, not a stable grid.

**The fix:** Don't reconstruct rows. Find the part of the format that's _deterministic regardless of layout_, anchor a regex on it, and let everything else fall out positionally.

For each FSMOne holding, the value block always has the same shape: `priceCcy price PAYMENT wacCcy wac qty invCcy invAmt pnlCcy pnl pnl% mvCcy mv` — five 3-letter currency codes, seven decimal numbers, one payment-method token, in that exact order. That's a 13-token regex with no ambiguity:

```
([A-Z]{3})\s+([\d,]+\.\d+)\s+(\S+)\s+([A-Z]{3})\s+([\d,]+\.\d+)\s+([\d,]+\.\d+)\s+...
```

Run it as `/g`, collect all matches, and the fund name is _whatever text falls between the previous match's end and this match's start_. A multi-line name with embedded `SGD`s collapses to a single string because the regex won't match on a `SGD` followed by `(formerly` — only on a `SGD` followed by a number. The hardest part of the parsing problem disappears once the anchor is right.

The `Cash Plus Fund` / `Cash` payment-method ambiguity? Solved by trimming a known set of payment-method tokens (`Cash|RSP|CPF|SRS|IA`) from the _tail_ of the captured name string. Wrong by construction in pathological cases (a fund actually named "Cash") but correct for every iFAST product I'd find in practice.

**The pattern:** When parsing semi-structured text that's been mangled by an extractor, look for the most rigid sub-pattern — usually a fixed sequence of typed tokens (currencies + numbers, dates, codes). Anchor a regex there, treat everything outside it as soft text, and let positional rules handle ambiguity at the edges. Versus the alternative of trying to reverse-engineer the original table grid, which is fragile to every layout variation the source might use.

Applies beyond PDFs: scraping JSON-shaped logs out of unstructured stdout, pulling a known-format token sequence out of a chat transcript, parsing email subjects with embedded codes — same idea. Find the part you can match exactly, anchor there, treat the rest as the soft remainder.

**FSMOne-specific bonus:** the format omits ISINs (UOB Kay Hian includes them). The route's downstream Yahoo `searchByIsin` lookup is gated on `if (h.isin)`, so an empty ISIN naturally skips the lookup and the user wires up the Yahoo symbol manually after import. No code change needed — the gate was already defensive. Worth noting because "feature works because the next consumer was defensive" is the kind of accidental-correctness that's only obvious in hindsight, and might bite the next person who tightens the validation.

### Monthly Unit-Trust Statements Should Reconcile, Not Duplicate

**The bug:** Unit-trust PDF upload was built as a convenient create flow: parse the monthly broker statement, prefill fund identity/NAV/units/cost, then submit and create a new `Position`. That is wrong for monthly statements. A broker statement is a point-in-time state for an existing fund holding, so uploading the next month's PDF should overtake the matching row instead of adding a duplicate line item.

**The fix:** Keep parsing on the backend, but make reconciliation a frontend form concern where the current user's positions are already loaded. `statementMatching.ts` matches parsed holdings against existing unit-trust positions in descending-confidence order: ISIN, provider/Yahoo symbol, exact fund code, exact fund name plus currency. If multiple rows match the same fund, the parsed broker maps to app storage (`UOB Kay Hian` → `UOB KH`, `FSMOne / iFAST` → `FSMOne`) and breaks the tie.

When `PositionForm` has a statement match, save calls `PUT /positions/:id` with the parsed units and cost basis instead of `POST /positions`. That naturally creates the existing `mode='reset'` history boundary, so older add/reduce history remains visible but becomes previous history before the broker statement reset. Manual-priced unit-trust assets also get the parsed NAV through `PATCH /assets/:id/nav`; Yahoo-backed unit trusts skip manual NAV update because that route intentionally only accepts manual-priced assets. Cash-pile funding is disabled for matched statement saves because this is reconciliation, not a new purchase.

**The pattern:** For recurring statement imports, treat the document as an authoritative state snapshot, not a transaction. Parse on stable identifiers, match conservatively, show the matched row in the form, then update/reset that row. Only create a new position when the statement cannot be confidently tied to an existing holding.

### Backfill Scripts as Ephemeral State, Not a Registry

**The bug:** Adding two new `AMOVASIN` positions (Amova Singapore Equity Fund, one in FSMOne and one in UOB Kay Hian — same fund, two brokers) to the prod snapshot history. Opened `backfill-equity-snapshots.ts` to add the entries. The `BACKFILLS` array already had six entries from prior runs (`D05.SI`, `S68.SI`, `OV8.SI`, `GLXY`, `EWY`, `LIONGLOB`). Initial instinct: "append the new ones, the script's docstring says re-running is idempotent."

**Why it isn't:** the script's idempotency claim is _within a single invocation_ — the audit captures a baseline snapshot total, then apply computes deltas relative to that captured baseline. Re-running mid-flight gives the same answer. But across separate `--apply` runs, the baseline captured the _second_ time already includes the _first_ run's modifications. Cash placeholders (`priorCashUsd`, `priorCashSgd`) are additive — they get added to `snapshot.totalValueUsd` whenever a snapshot's date is before the entry's `heldSince`. Re-applying with the same entry adds the same 100k SGD again. After two apply runs the Jan 1 snapshot would be 400k SGD heavier than it should be; YTD return tanks.

Caught it by inspecting `LionGlobal`'s prod quantity (`68_482.15`) vs the script's `BACKFILLS` value (`68_153.43`). The 328.72-unit gap is exactly the dividend reinvestment that landed _after_ the original backfill. So the script's six entries weren't a copy of prod state — they were the _input_ of the _previous_ backfill run, frozen in time. Treating them as a registry would have re-applied that delta on top of an already-modified DB.

**The fix:** rewrite `BACKFILLS` to _only_ the new entries (two `AMOVASIN` rows). Removing the old entries broke a hardcoded `BACKFILLS.find((b) => b.symbol === 'LIONGLOB')!` that prepared a Yahoo-fallback interpolation specifically for that one symbol. Generalised it: any symbol with `priorCashSgd + heldSince` and zero Yahoo points falls back to a `Map<symbol, InterpolationCfg>` keyed linear interpolation. Multiple entries on the same symbol (the FSMOne + UOB case) collapse to a weighted-average purchase NAV per symbol, since the historical NAV trajectory is shared across the brokers — only `quantity` and `heldSince` differ per entry.

**The pattern:** _additive_ migrations (anything that mutates state by `+= delta` rather than `:= absolute`) need stricter discipline than declarative ones. They're not idempotent, so the source has to either:

1. Be ephemeral input — rewritten per run, never a registry of past work (this script's choice)
2. Track a "last applied" cursor so re-runs skip already-applied entries
3. Convert to absolute states — record "what the snapshot total should be" rather than "delta to add"

(1) is fine for one-shot scripts because the audit JSON is the registry. The mental model: `BACKFILLS` is the _next migration to write_, not the migration _log_. The log is the audit files. Mixing the two — keeping old entries in `BACKFILLS` for "documentation" — is the failure mode.

**Multi-position-same-symbol bonus:** the script identifies positions by `symbol → asset → first-matching-position`, which would silently collapse two `Position` rows sharing one `assetId` into one. But the actual mutation path doesn't go through the position object — `computeContribution` reads `cfg.quantity` from the `BACKFILLS` entry directly, and `applyPlans` deletes by `(snapshotId, assetSymbol)` then `createMany`'s fresh rows from `newTargetPositions`. So two entries with the same symbol produce two `SnapshotPosition` rows per snapshot — exactly what we want. The first-position-wins lookup in the sanity-check loop is purely cosmetic (a quantity mismatch warning). Worth knowing because the obvious-looking "bug" — "you can't backfill two positions with the same symbol" — turns out not to be a bug at all, but only because the mutation path skips the lookup. Another instance of "feature works because the path that matters bypasses the path that doesn't."

### Three 500s That Were Really One Missing `prisma generate`

**The bug:** After a fresh `npm ci` at the monorepo root, three investors route tests failed with 500s where 400/201/204 were expected — but only on the local machine; CI stayed green. The real exception (swallowed by the test's mocked logger) was `Cannot read properties of undefined (reading 'Serializable')`. Prisma's postinstall can't find `packages/backend/prisma/schema.prisma` from the repo root, so it leaves `node_modules/.prisma/client` as an ungenerated stub. The stub has the runtime pieces but none of the schema-generated exports — `Prisma.TransactionIsolationLevel` is `undefined` — so exactly the handlers that evaluate `Prisma.TransactionIsolationLevel.Serializable` at request time threw before their (mocked) transactions ever ran. Tests that rejected input before reaching `$transaction` passed, which made it look like a mock-shape or Windows problem. CI only passes because `ci.yml` runs `npx prisma generate` explicitly between `npm ci` and `npm test`.

**The fix:** A vitest `globalSetup` (`packages/backend/vitest.globalSetup.ts`) probes whether the client is generated and runs `npx prisma generate` automatically when it isn't. This guards every invocation path — `npm test`, root test script, and direct `vitest run` — with near-zero cost when the client is healthy.

**The trap inside the fix:** The first version imported `@prisma/client` directly in the globalSetup to check the enum. That broke a _different_ test: the generated Prisma client auto-loads `packages/backend/.env` into `process.env` on import, globalSetup runs in vitest's main process, and forked workers inherit its env — so the dev `.env`'s `RATE_LIMIT_MAX=10000` leaked into `constants.test.ts`, which asserts the 200 default. Per-file fork isolation normally contains that side effect; the main process is the one place it escapes. The probe now runs in a child process so nothing touches the main process env.

**The lesson:** When N tests fail and they're exactly the ones that reach a particular expression, suspect that expression's runtime dependencies before the test mocks. And treat vitest's `globalSetup` as a shared-environment zone: anything it imports runs its side effects into every worker.

---

## Best Practices That Paid Off

### 1. TypeScript Everywhere

Full TypeScript from database to UI. Prisma generates types from the schema. API types are shared. Refactoring is fearless.

```typescript
// One source of truth for Position
type Position = Prisma.PositionGetPayload<{
  include: { asset: true };
}>;
```

### 2. Validation at Boundaries

Never trust incoming data. Validate with Zod:

```typescript
const createPositionSchema = z.object({
  assetId: z.string().uuid(),
  quantity: z.number().positive(),
  averageCost: z.number().nonnegative(),
  storage: z.enum(['WALLET', 'CEX', 'DEFI', 'BANK']),
});

router.post('/', async (req, res) => {
  const parsed = createPositionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errors: parsed.error.issues });
  }
  // Safe to use parsed.data
});
```

### 3. Optimistic Updates

Don't wait for the server to confirm a change:

```typescript
const createPosition = useMutation({
  mutationFn: api.createPosition,
  onMutate: async (newPosition) => {
    // Cancel outgoing refetches
    await queryClient.cancelQueries(['positions']);

    // Snapshot current state
    const previous = queryClient.getQueryData(['positions']);

    // Optimistically update
    queryClient.setQueryData(['positions'], (old) => [...old, { ...newPosition, id: 'temp-id' }]);

    return { previous };
  },
  onError: (err, _, context) => {
    // Rollback on error
    queryClient.setQueryData(['positions'], context.previous);
  },
  onSettled: () => {
    // Refetch to ensure consistency
    queryClient.invalidateQueries(['positions']);
  },
});
```

The UI updates instantly. If the server fails, we rollback.

### 4. Meaningful Error Messages

```typescript
class AppError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public details?: object
  ) {
    super(message);
  }
}

// Usage
throw new AppError('Position not found', 404, {
  positionId,
  userId,
  suggestion: 'Check the position ID is correct',
});
```

### 5. Advisory React Audits

React Doctor is useful as a second pair of eyes for the frontend, but it works best like a smoke detector, not an autopilot. The first scan surfaced exactly the kind of things humans tend to miss in a polished dashboard: comboboxes without complete ARIA wiring, click-only wrappers in table actions, and date work hiding inside render paths.

The useful pattern is:

```bash
npx -y react-doctor@0.1.4 packages/frontend --offline --full --fail-on none
```

Run it pinned and offline, then triage. Fix the user-facing stuff first: keyboard access, labels, ARIA relationships, and render correctness. Leave noisy mechanical guidance for a separate sweep. Otherwise you end up polishing the wrench while the sink is still dripping.

After the high-signal fixes, the remaining warnings were mostly policy friction: React 19 `forwardRef` migration nudges in a React 18 app, shadcn/Radix export patterns that look dead to a scanner, and design opinions that disagreed with FolioBuddy's existing visual system. The repo now keeps that decision in `react-doctor.config.json`. This makes the score useful again: if the configured scan drops below 100, assume it found something new enough to deserve attention, not just an old debate with a different hat.

### 6. Keep Component Files Component-Only

React Fast Refresh is happiest when `.tsx` files export components and type-only things, not a grab bag of runtime helpers. When a component also needs reusable math or clipboard formatting, move that into a plain `.ts` module and import it back.

Recent examples:

- `TradeLensViews.tsx` exports the UI, while `tradeLensModels.ts` exports ticker/monthly aggregation helpers.
- `PositionTable.tsx` renders the table, while `positionClipboard.ts` owns the portfolio JSON copy format.
- `button.tsx` keeps `buttonVariants` private because nothing outside the module needs that runtime export.

The payoff is small but real: Fast Refresh warnings stay meaningful, lint output stays quiet, and files tell you what kind of thing they are before you even open them.

### 7. Desktop Preferences Should Not Leak Into Mobile

The collapsible sidebar is a useful desktop preference, so it persists in localStorage. But mobile navigation has a different job: quick orientation and large touch targets. The shell keeps those modes separate with responsive classes — the persisted desktop rail only applies at `lg`, while the mobile drawer stays 256px wide with labels.

The pattern: persist preference, not layout dogma. A good setting remembers the user's intent, then adapts it to the device instead of blindly replaying pixels.

---

## Deployment: Public Shape

### Backend → Node API Host

The backend runs as a Dockerized Node service behind `https://api.foliobuddy.xyz`:

- **Dockerfile:** `packages/backend/Dockerfile` (multi-stage build, node:20-alpine)
- **Startup command:** `npx prisma migrate deploy && node dist/index.js`
- **Private ops note:** host IPs, dashboard URLs, app IDs, container IDs, and firewall details live outside the public repository.

**Deploying backend changes:** GitHub Actions workflow (`deploy-backend.yml`) auto-deploys on push to main when backend files change, then runs a health check to verify the new version is live.

**Important:** Provider "restart" and "deploy" actions may differ. Restart can reuse an old image; deploy should rebuild from source, run migrations, and start the new image.

### Database → PostgreSQL

The database is PostgreSQL on a private network. Exact hostnames, credentials, exposed ports, firewall rules, and backup locations belong in private ops notes, not the public repo.

**Why self-hosted instead of managed Postgres?**
We originally used a managed Postgres service, but wanted more control and cost savings. The important engineering lesson is to keep migrations reproducible and to verify which database URL production actually uses before moving data.

**Current production URLs:**

- Backend: `https://api.foliobuddy.xyz`
- Health check: `/health` returns `{"status":"ok"}`

### Database Backups

Automated backups run on a private schedule and write to private object storage. Public docs should describe the backup expectation, not bucket names, server paths, or restore commands.

### Frontend → Vercel

```json
// vercel.json (root)
{
  "rewrites": [{ "source": "/api/:path*", "destination": "https://api.foliobuddy.xyz/api/:path*" }]
}
```

**The API proxy pattern:** Frontend makes requests to `/api/*`, and the static host rewrites them to the backend API. This avoids CORS issues and keeps client configuration stable.

**Current production URL:**

- Frontend: `https://foliobuddy.xyz`

Vercel provides:

- Auto-deploy on push to main (frontend only)
- Preview deployments for PRs
- Automatic HTTPS
- SPA routing (all paths → index.html)

---

## What I'd Do Differently

### 1. ~~Start with a Design System~~ (Done!)

Ran a full design critique using the impeccable toolkit (scored 25/40), then executed a 9-skill design overhaul. The project now has: custom indigo-tinted color palette, Plus Jakarta Sans + JetBrains Mono fonts, `.impeccable.md` design context file, skeleton loading states, HelpTooltip components, and a coherent visual identity inspired by Linear/Raycast and Dune Analytics. Second critique pass (scored 29/40) focused on visual hierarchy: replaced Portfolio's 5-card summary grid with a hero Total Value layout matching Dashboard, moved destructive actions into overflow menus, surfaced key trade stats in collapsed headers, and added touch support for HelpTooltips.

Then a technical audit (scored 11/20) drove a comprehensive hardening pass across 43 files: ARIA combobox patterns on search dropdowns, keyboard-navigable tables and collapsible sections, CSS custom properties for profit/loss/warning/info tokens, centralized chart colors in `chartColors.ts`, Vite vendor chunk splitting (recharts/clerk/sentry/socket.io as separate chunks), lazy-loaded Dashboard, removed global refetchInterval polling, React.memo on PositionRow, flattened Settings/Investors page layouts, and safe dialog sizing for mobile. The lesson still stands: starting with a design system would have saved the retrofit.

### 2. ~~API Versioning~~ (Done!)

Added `/api/v1` prefix with backward-compatible legacy routes at `/api`. Frontend now uses `/api/v1` paths. Backend must deploy before frontend when versioning paths change.

### 3. ~~Integration Tests~~ (Done!)

We now have 68 backend tests: unit tests for utilities AND integration tests for route handlers (positions, trades, snapshots) using supertest with mocked Prisma. These verify computed fields, validation errors, ownership checks, and pagination. The remaining gap: end-to-end tests covering the full frontend→backend flow.

---

## Quality of Life Features

### Dark Mode

Implemented using Zustand with a simple light/dark toggle (no "system" option — keeps it simple).

**Key implementation details:**

- Theme is applied by adding/removing the `dark` class on `document.documentElement`
- A script in `index.html` runs before React loads to prevent flash of wrong theme
- Theme persists to localStorage via Zustand's `persist` middleware
- Default is `dark`

### Keyboard Shortcuts

Using `react-hotkeys-hook` for global keyboard shortcuts:

| Key            | Action                      |
| -------------- | --------------------------- |
| `D`            | Navigate to Dashboard       |
| `P`            | Navigate to Portfolio       |
| `T`            | Navigate to Trades          |
| `I`            | Navigate to Investors       |
| `S`            | Navigate to Settings        |
| `/`            | Toggle theme (light ↔ dark) |
| `Cmd/Ctrl + K` | Show shortcuts help modal   |

Shortcuts are disabled when typing in input fields via `enableOnFormTags: false`.

### Error Tracking with Sentry

Integrated Sentry for production error monitoring on both frontend and backend.

**Frontend:**

- Initializes only when `VITE_SENTRY_DSN` is set (silent skip in development)
- Includes browser tracing and session replay integrations
- Custom `ErrorFallback` component shows user-friendly error UI with error ID
- Wrap the entire app in `Sentry.ErrorBoundary`

**Backend:**

- `initSentry()` called before Express initialization so Sentry can auto-instrument
- `Sentry.captureException(err)` in errorHandler for unexpected 500-level errors only
- Skips Zod validation errors (400) and AppErrors with status < 500
- Gracefully skips when `SENTRY_DSN` env var is not set (safe for dev)

### CSV Export

Added convenient export buttons on Portfolio and Trades pages:

- **Portfolio page:** "Export CSV" button downloads all positions
- **Trades page:** Dropdown menu with options for "All Trades", "Open Trades", "Closed Trades"

These use the existing backend `/api/export/csv/positions` and `/api/export/csv/trades` endpoints.

### Copy/Paste System (Positions, Trades, History)

Need to transfer data between accounts or back up your records? The copy/paste system is consistent across all major tables.

**The pattern is the same everywhere:**
| Page | Copy Individual | Copy All | Import Location |
|------|-----------------|----------|-----------------|
| Portfolio | Clipboard icon per row | "Copy All" button | Add Position → Import tab |
| Trades | Clipboard icon per row | "Copy All" button | Log Trade → Import tab |
| History | Clipboard icon per row | "Copy All" button | Add Snapshot → Import tab |

**Position format (JSON):**

```json
[
  {
    "asset": {
      "coingeckoId": "bitcoin",
      "symbol": "BTC",
      "name": "Bitcoin",
      "category": "LIQUID_CRYPTO"
    },
    "quantity": 6.2315,
    "avgCostUsd": 88888,
    "storageType": "CEX",
    "storageLocation": "Binance",
    "notes": "Spot",
    "custodyOf": "Mum"
  }
]
```

> `custodyOf` is optional — only included for positions held on behalf of others. Omit it (or set to null) for your own positions.

**Trade format (JSON):**

```json
[
  {
    "asset": {
      "coingeckoId": "bitcoin",
      "symbol": "BTC",
      "name": "Bitcoin",
      "category": "LIQUID_CRYPTO"
    },
    "direction": "LONG",
    "entryPrice": 50000,
    "exitPrice": 55000,
    "quantity": 0.1,
    "entryDate": "2024-01-15T10:00:00.000Z",
    "exitDate": "2024-01-20T10:00:00.000Z",
    "status": "CLOSED",
    "notes": "Test trade",
    "tags": ["swing"]
  }
]
```

**Snapshot format (JSON):**

```json
[
  {
    "timestamp": "2024-01-15T00:00:00.000Z",
    "snapshotType": "MANUAL",
    "source": "MANUAL",
    "totalValueUsd": 50000,
    "totalCostBasis": 40000,
    "notes": "Monthly checkpoint"
  }
]
```

**Why one format?** We originally had two formats (simplified for import, full for backup). But maintaining two formats was confusing—users copied in one format and couldn't paste it back. Now there's one unified format per entity type: what you copy is exactly what you can import.

**Import features:**

- **Paste from Clipboard** - One-click paste button
- **Manual input** - Paste or type JSON in textarea
- **Validation** - Checks JSON format, required fields, data types
- **Preview** - Shows count of items to be imported
- **Auto-create assets** - If an asset doesn't exist, creates it from CoinGecko
- **Bulk import API** - Backend endpoint handles arrays efficiently

**Visual feedback:**

- Copy buttons show a green checkmark for 2 seconds after successful copy
- Button text changes to "Copied!" temporarily
- Import dialog shows count of items ready to import

### Inline Edit/Delete Actions

Every data table has consistent action buttons per row:

| Icon      | Action                                 | Confirmation                       |
| --------- | -------------------------------------- | ---------------------------------- |
| 📋 Copy   | Copies item to clipboard               | Green checkmark feedback           |
| ✏️ Edit   | Opens edit dialog with form pre-filled | None (dialog has Cancel)           |
| 🗑️ Delete | Opens confirmation dialog              | "Are you sure?" with Cancel/Delete |

**The edit pattern:**

```typescript
// Same form component handles both create and edit
<TradeForm trade={existingTrade} onSuccess={handleClose} />  // Edit mode
<TradeForm onSuccess={handleClose} />                         // Create mode

// Form detects mode from prop
const isEditing = !!trade;
const mutation = isEditing ? useUpdateTrade() : useCreateTrade();
```

This pattern keeps forms DRY—one component, two modes.

### Position Editing: correction vs accumulation

This workflow got better once we stopped pretending every edit is the same kind of edit.

- `Edit Totals` is for corrections
- `Add/Reduce Position` is for the normal "I bought more" or "I trimmed some" flow

`Add` asks for quantity plus either total cost or average cost, mirroring the create-position flow and deriving the other field live. Then it recalculates weighted average cost automatically. The preview also moved from a loose inline display to a proper Old/New comparison table, because financial UI should make deltas obvious without making you squint.

`Reduce` used to ask for quantity only. It now shows the same total/avg pair, labelled Total Proceeds / Avg Price and optional, plus a "Fund To" cash pile. The point is symmetry with Add's "Fund From": when you trim a position, the cash has to land somewhere. What the pair does _not_ do is touch the average cost. Cost basis still comes off at the current average (that is what keeps the remaining position's P&L honest); the proceeds are recorded on the history row and, if a pile is chosen, deposited into it as a paired `add` that shares the reduce row's `operationId`, so cancelling one side pulls the other back too. The ledger then shows the sale price and the realized P&L for that slice instead of the average cost that came off.

### Real-Time WebSocket Updates

No more waiting 60 seconds for price updates. The dashboard now receives instant updates via WebSocket when prices refresh.

**Architecture:**

```
Frontend (React)
    ↕ Socket.io (WebSocket/polling fallback)
Backend (Express + Socket.io)
    ↓ Broadcasts after price refresh
All connected clients
```

**Key implementation details:**

1. **Backend Socket Service** (`socketService.ts`):
   - Socket.io server initialized with CORS config matching the Express app
   - Clerk JWT verification on WebSocket handshake (same auth as REST API)
   - Users join a `user:{userId}` room for targeted messages
   - Two broadcast methods: `prices:updated` (all clients) and `portfolio:updated` (user-specific)

2. **Scheduler Integration**:
   - After `priceService.refreshAllPrices()`: broadcast price update to all clients
   - After `priceService.updatePositionValues()`: send portfolio update to each user with positions

3. **Frontend Hook** (`useWebSocket.ts`):
   - Connects with Clerk token on mount
   - Auto-reconnection with exponential backoff (Socket.io handles this)
   - On `prices:updated`: invalidates React Query cache for portfolio/positions/prices
   - On `portfolio:updated`: invalidates user-specific queries
   - Returns connection status and last update timestamp

4. **Connection Status Indicator**:
   - Green pulsing dot + "Live" when connected
   - Yellow dot + "Connecting..." during reconnection
   - Gray dot + "Offline" when disconnected (React Query polling continues as fallback)
   - Tooltip shows last update time

**The fallback pattern:**

```typescript
// React Query config in main.tsx
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: 60000, // Still polls every 60s as fallback
    },
  },
});

// When WebSocket is connected, we invalidate queries immediately
// When disconnected, React Query's polling kicks in automatically
```

**Why Socket.io instead of native WebSockets?**

- Auto-reconnection with exponential backoff
- Fallback to HTTP long-polling if WebSockets blocked
- Room system for user-specific messages
- Built-in heartbeat to detect stale connections

### The Public Landing Page

For a long time, a stranger landing on foliobuddy.xyz hit a bare Clerk sign-in box — the app is invite-only, so the public domain told visitors nothing. The landing page (August 2026) fixes that: signed-out visitors at `/` now get a marketing page that shows what the app does, while sign-in moved to `/sign-in` (any other signed-out path still goes straight to sign-in, since deep links are almost always returning users).

A few decisions worth remembering:

- **The product is the hero.** Instead of screenshots, the hero is a hand-built miniature of the real dashboard — ticking net worth (reusing `useAnimatedNumber`), a self-drawing sparkline, the allocation donut, live-ish position rows — tilted in 3D and following the pointer. It's all fake, deterministic data in `landingData.ts`; the panel is `aria-hidden` and the copy carries the meaning.
- **The scroll story explains snapshots better than words.** A 320vh section pins a year-long portfolio chart that draws itself as you scroll (inspired by ekrammethod.com). Milestone annotations appear as the line reaches them: daily snapshot, drawdown from ATH, benchmark overlay vs BTC, new ATH. (Copy is deliberately time- and location-neutral — no "5 AM SGT", no Singapore broker names — so the public page doesn't read as one person's setup.) The stroke draw uses arc-length fractions (not x-fractions) so the visible line tip and the crosshair dot never desync on steep segments.
- **SVG gotcha:** font-size on SVG `<text>` is in viewBox units, so axis labels that look fine on desktop become ~4px on a phone. Fix: larger font + fewer labels under the `sm` breakpoint.
- **No recharts on the landing.** Everything is hand-rolled SVG, so the landing chunk stays ~33 kB (lazy) and the signed-in bundle is untouched.
- **Forced dark.** The landing wraps itself in a `dark` class div — it's the one art-directed surface, and dark is the brand's primary theme. The app's own theme handling is untouched.
- **Ship a feature, reflect it on the landing (August 2026).** Standing rule now in CLAUDE.md: every key user-facing feature gets assessed for a landing page reflection. The News tab is the reference example — a full-width CapabilityBento showcase (the one shape no other row used) with a deterministic mini-feed mirroring the real UI's Important / Primary source badges. Demonstrate, never fetch.
- **Reduced motion is a real path, not an afterthought:** the scroll section renders fully drawn with all annotations as a static grid, entrances become instant, and the tilt/tick loops never start.

### Per-User Snapshot Time

The daily snapshot used to be one hard-coded cron: `0 5 * * *` in `Asia/Singapore`, looping every user. Fine for one person in one city; wrong the moment a friend wants their snapshot at 1 AM, or lives in New York. August 2026 made it a per-user preference: `User.snapshotHour` + `User.snapshotTimezone`, defaulting to `5` / `Asia/Singapore` so nobody's schedule moved on migration.

How it works now — the scheduler ticks **every hour** (`0 * * * *`, UTC) and, for each user, checks whether this tick contains their local scheduled instant. Weekly on their local Sunday, monthly on their local 1st, all at the same hour. `lib/snapshotSchedule.ts` does the calendar math through `Intl.DateTimeFormat`: a skipped 2 AM on spring-forward runs at the first valid instant, repeated hours run once, and local-day bounds end at the next local midnight rather than an assumed 24 elapsed hours.

Things worth remembering:

- **Scheduled snapshots are idempotent across app instances.** `Snapshot.scheduledLocalDate` stores the user's `YYYY-MM-DD` only for scheduler-created rows, and the database uniquely constrains `(userId, snapshotType, scheduledLocalDate)`. `createSnapshotOnce()` still checks the user's local calendar day first to avoid expensive duplicate work, while the unique key closes the race between an hourly tick, startup catch-up, or overlapping deployments. Manual snapshots keep the field null and are unaffected.
- **Resolve local midnight until the wall clock is stable.** A single timezone-offset correction is insufficient in zones such as `Asia/Jerusalem`, where the offset at UTC midnight can differ from the one at local midnight; it can land at 23:00 on the prior date and make that day's schedule invisible. `startOfLocalDay()` now iterates to the requested wall-clock midnight, while the schedule scan always compares against the requested instant's local date as a second guard.
- **Corrupt preferences degrade to defaults, never to silence.** `resolvePreference()` treats an invalid hour or an unknown timezone (say, from a hand-edited row) as `5` / `Asia/Singapore` instead of throwing inside the loop and starving every other user. The API also validates on the way in — Zod requires an integer 0–23 and a timezone `Intl` can actually format, so `SGT` and `Mars/Olympus` both 400.
- **The catch-up-on-boot logic went per-user too.** It used to ask "is it past 5 AM SGT?"; now it asks, per user, "has _your_ scheduled instant for today passed, and is today's DAILY snapshot missing?"
- **One deliberate behaviour change:** weekly snapshots used to fire at Sunday 00:00 UTC for everyone. They now fire at each user's own snapshot hour on their local Sunday — coherent with daily/monthly, and it means all three land together in the user's morning. For the default it moved from 08:00 SGT to 05:00 SGT once.
- **Frontend `tsconfig.lib` predates `Intl.supportedValuesOf`** (ES2023), so `snapshotPreferences.ts` reads it structurally with a fallback list rather than bumping the whole project's lib target for one call.
- **Preview-server gotcha while building this:** `preview_start` launches from the session's original directory, so after switching worktrees it kept serving the _old_ worktree's source on :4000 — the new Settings section simply wasn't in the served `Settings.tsx`. If a change "isn't showing up" in a worktree, fetch the source file from the dev server and grep for your symbol before debugging React. Fix was starting Vite by hand from the right directory.

### Agent identity mapping must rotate with Clerk

The agent endpoint has two independent controls: `AGENT_API_KEY` proves the caller is allowed, while `AGENT_USER_ID` selects which Clerk user's portfolio is queried. In August 2026 the owner Clerk/admin identity rotated and the Coolify sync updated only `ADMIN_USER_IDS`. Agent calls still returned HTTP 200, but every portfolio field became zero because the accepted key was mapped to a stale user ID.

The durable fix is for `sync-backend-env.yml` to validate the single owner ID, write it to both `ADMIN_USER_IDS` and `AGENT_USER_ID`, redeploy, and then verify the agent endpoint returns a non-zero position count. Authentication success alone is not a sufficient smoke test for account-scoped automation.

### The News Tab (August 2026)

The News tab (`/news`, between Trades and History) answers a simple question every portfolio app eventually gets asked: "what's happening to the stuff I own?" It shows Yahoo Finance headlines for every owned position plus open-trade tickers, in the same Crypto → Equities structure as the Portfolio page, with a Macro section for Fed/CPI/market-wide news standing in for Cash (cash has no news, but the forces moving it do).

The satisfying part: the data pipeline already existed. `YahooFinanceProvider` had been calling Yahoo's search endpoint all along with `newsCount: 0` — the headlines were being explicitly thrown away. The feature is essentially "stop discarding the news field": a `getNews()` method on the provider, a `newsService` that maps holdings to Yahoo tickers, and a page.

Things worth remembering:

- **One symbol universe, two dialects.** CoinGecko crypto assets store plain tickers (`BTC`), so news lookups append `-USD` (Yahoo's crypto convention). Yahoo-priced equities/UTs already store an exact Yahoo ticker in `providerAssetId` (`285A.T`, `D05.SI`) — pass it through untouched. Manual-priced assets, stables, cash, NFTs and angels have nothing queryable and are skipped entirely.
- **Cache successes (even empty ones), never failures.** A ticker with no news is a valid, cacheable answer; a Yahoo outage is not — caching it would pin an empty feed for the full 15-minute TTL. The split lives in `getNews()`: `set()` only on a successful response.
- **Dedupe per section, biggest holding wins.** Yahoo tags one story with many tickers, so the same headline would otherwise render under BTC _and_ ETH. Groups are built in position-value order and a per-section `Set` of story ids keeps each story with the largest holding.
- **No money on the page = no privacy plumbing.** The page deliberately shows no monetary values, so it needed zero `useMoneyFormatter` wiring — the first data page where the global privacy toggle is a no-op by design.
- **Pre-existing lockfile lesson re-learned:** a casual root `npm install` rewrote `package-lock.json` (pruned optional `@emnapi/*` entries) — exactly the churn `docs/DEPENDENCIES.md` warns about. Restore the committed lockfile and use `npm ci`.

### The News Ranking Layer (August 2026)

The first version of the News tab treated Yahoo's newest results as equally valuable headlines — a Motley Fool listicle from ten minutes ago outranked a two-day-old earnings release. The ranking layer (`packages/backend/src/services/news/`) fixes that with four deterministic dimensions scored separately: **source quality** (publisher tiers 1–4 from a testable classification module), **materiality** (headline event patterns — earnings, regulation, M&A, security, tokenomics…), **portfolio relevance** (held beats open-trade-only, with a small size boost that can never rescue junk), and **recency** (24-hour half-life decay, so important news ages slowly and noise ages fast). No LLM in the loop — every ranking is explainable, testable, and cheap enough for every page load.

Things worth remembering:

- **Clickbait patterns veto event patterns.** "Bitcoin price prediction: could BTC reach $200K after ETF approval?" names a real regulatory event, but the headline is speculation — the classifier checks clickbait first and forces `low` importance. Order of checks _is_ the policy.
- **Unknown publishers are unrated, not bad.** They score like tier 4 but carry a `null` label so the UI never claims to know something it doesn't. The denylist stays tiny — only clearly spammy sources; quality complaints belong in tier 4, not the denylist.
- **One clustering space for the whole page.** Stories cluster by id → canonical URL → normalized-title signature (72h window), holdings and macro together — so a Fed story fetched under both `BTC-USD` and `^GSPC` renders exactly once, in the most relevant spot, tagged with every affected symbol. Five outlets syndicating one press release become one row represented by the best publisher, never five confirmations.
- **"Important" is a claim about decision relevance, not truth.** The Top stories block requires high materiality _and_ a tier ≤ 3 source — a dramatic hack claim from an anonymous blog never gets the badge — and it stays empty on quiet days rather than being manufactured.
- **Test fixtures can be too fake for the clusterer.** `Story spx-1`/`Story spx-2` titles normalized to identical signatures (single digits are dropped) and correctly clustered — the test "failure" was the fixture, not the code. Deterministic clustering needs fixtures with realistic word shapes.
- **The deploy-window shape gap is real.** The new frontend reading `news.topStories.length` crashes against the old backend's response during the backend-before-frontend deploy gap — surfaced live as an HMR artifact, fixed with a `?? []` guard. New response fields always need one release of frontend tolerance.
- **Official-source recognition beats publisher trust.** `Asset.officialDomain` (one nullable column + admin API field) lets the ranking recognize an issuer's own newsroom — `nvidianews.nvidia.com` earns "Company announcement" because the _domain_ matches the stored official site, suffix-anchored so `nvidia.com.attacker.net` never does. The feedback loop landed the same way the spec asked: a per-row flag that logs story metadata only, so real usage tunes the classifier instead of intuition-driven regexes.
- **A cache key is a claim about what makes two things the same.** The first enrichment cache was keyed by story id alone — but `whyItMatters` is written for a specific user's holdings, so user B could receive an explanation generated for user A's portfolio context (no values leaked, but wrong and revealing). The key now includes the sorted affected symbols: same story + same holding context shares the cache, anything else regenerates. Human review caught this; worth generalizing — whenever cached output depends on per-user input, that input belongs in the key.
- **The evidentiary bar beats more cleverness.** Post-review tightening: tier 1 "Primary source" comes only from official domains (a publisher string saying "SEC" earns nothing), and tier-3 specialists reach Top stories only when a second distinct publisher covers the same story. The feed does headline curation, not fact-checking — the docs say so, and the badges are calibrated to that claim.
- **Stage 2 enrichment is a bonus lane, never a dependency.** AI summaries (Claude API, opt-in via `ANTHROPIC_API_KEY`) run in a background serial queue after `/news` responds, only for Top stories, and only from the actually-fetched article body — an unreachable/paywalled article means no summary rather than a headline-guess. The UI polls briefly, renders what arrived, and labels it "AI summary from the article" with a confidence level. Gotcha: the SDK's `zodOutputFormat` helper needs the Zod v4 API — with zod 3.25+ that's the `zod/v4` subpath import, module-local so the rest of the backend stays on classic zod.
- **"Primary source" must be a registrable suffix, never a prefix or substring.** The adversarial review caught two critical holes in the first cut: any site could self-grant tier 1 via an `ir.`/`investor.` subdomain, and `includes('.gov.')` matched `sec.gov.uk.attacker.com`. Official status now requires an end-anchored government suffix or an explicit allowlist — anything a publisher can self-assign grants nothing. Same review also caught that a cluster's displayed headline and its importance label could come from _different_ members, quietly defeating the clickbait veto — labels now always describe the headline the user actually reads.

### X Posts as a News Source (September 2026)

Posts from the owner's validated X roster now sit beside headlines (story and tuning: "Letting Trusted Analysts Into the News Tab" above; reference: `docs/NEWS.md` "X posts"). Things worth remembering:

- **Collect for everyone, match per person.** A background job (production only, every 15 minutes) stores every roster post in the `XPost` table, and each `/news` request matches the stored posts against that user's holdings. Holdings never reach the provider, a user request never costs a provider call, and adding users costs nothing extra.
- **Roles, not publishers, carry trust, silently.** validatex's `allowed_use` policies map to anchor / corroboration / radar in `xSources.ts`, the only place the policy vocabulary lives. Roles shape ranking but are never shown: role labels were built first, then dropped on the owner's call, and the API sends every post as unrated (tier 4, no label), so hiding them is more than a UI trick. The roster itself (which handles, which role) is a private env secret because this repo is public; `npm run -s news:x-sources -- <csv>` rebuilds it and refuses policies it doesn't know.
- **A watermark from the data, not from memory.** Each batch resumes from its own newest stored post, so a failed batch retries its window on the next poll and a redeploy needs no state. Rows are written only after a batch's pages all succeed, and a daily call budget (twice the steady-state need), a running flag, bounded pages and no run at boot cap the worst case.
- **What two independent reviews caught before shipping.**
  - _Privacy:_ roster handles in a code comment, and roster names in the Sentry breadcrumbs and traces of every search URL. The fetch integration now skips twitterapi.io.
  - _Correctness:_
    - Quote dedupe always dropped the _quoting_ post, so an anchor confirming a radar lead vanished, and only on the holding page. It now keeps the stronger role, and does so before any role filter.
    - "SK hynix" (the company's own lowercase spelling) failed the capital rule.
    - A Korean particle glued to a name ("TSMC의") broke the word boundary.
    - Two unrelated Korean posts reduced to the same two Latin words and merged into one story.
    - The first word of "Vanguard S&P 500 ETF" matched every Vanguard post.

  Each fix has a test that fails without it.

- **Verified locally without Docker:** a throwaway database on the Homebrew Postgres, `prisma migrate deploy`, `npm run news:collect-x -- --days 2` (238 real posts for about 4 cents), then the scale seed plus local auth bypass to see real posts on the real page. The bypass still needs syntactically valid Clerk keys, because `clerkMiddleware()` runs globally, so dummy `pk_test_`/`sk_test_` values stand in.

---

## Pre-Launch Checklist

Before making the app public:

- [x] **Add Sentry DSNs** - Added `SENTRY_DSN` to backend hosting and `VITE_SENTRY_DSN` to frontend hosting, both redeployed
- [x] **Migrate backend/database hosting** - Backend and database now run on the current production host
- [x] **Set up auto-deploy** - Added provider API credentials as GitHub secrets; `deploy-backend.yml` triggers on push to `packages/backend/**`

---

## The Road Ahead

Features I want to add:

- [ ] Mobile app (React Native, sharing the codebase)

Recently completed:

- [x] **Perp exposure carved out of the By Asset donut's Cash slice:** the Dashboard's By Asset chart counted perp margin as pure Cash, even though the Portfolio tab already shows it as a separate "Perp:" line and the Exposure metric already treats it as market risk. Dashboard passes the server-backed perp value into `AllocationCharts`, and a small pure helper (`allocationMath.splitCashAndPerps()`) moves it from Cash into its own "Perps" slice. The subtle bit is the clamp: perp position size can legitimately exceed available cash (leverage), but this donut allocates net worth — slices must keep summing to the portfolio total — so the Perps slice caps at the cash bucket and Cash bottoms out at zero instead of going negative and silently vanishing from the chart. The detail chart's "Auto" bucket resolver also had to learn to skip the new slice name, or a perps-dominant book would have crashed it looking up `detailedByBucket['Perps']`. Cash Breakdown and By Storage intentionally still show full cash — they answer "where is my money parked?", not "what is it exposed to?". Lesson: when a derived slice can exceed its source bucket, decide up front whether the chart shows allocation (clamp) or leverage (let it overflow) — a donut can only ever do the former.
- [x] **Clerk mirror identity guards:** the migration map now fails closed if any source user lacks an email or if a same-email target carries another source user's `external_id`. A partial or ambiguous map is more dangerous than no map because it can strand a portfolio or attach it to the wrong Clerk identity. Focused tests lock both abort paths in place.
- [x] **Clerk Development → Production instance cutover (2026-08-18):** production had been running on Clerk's _Development_ instance since launch — "Development mode" badge, Clerk's shared dev OAuth apps, a `*.clerk.accounts.dev` frontend API. The catch is that Clerk never moves users between instances, and in this app `User.id` _is_ the Clerk user id with every table cascading from it, so a plain key swap would have left everyone's portfolio orphaned under the old id while `ensureUser` created fresh empty rows. The migration became a small, rehearsable pipeline: `clerk-mirror-users.ts` pre-creates the same people on the production instance (real email, `external_id` = old id) and writes an id map; `remap-clerk-user-ids.ts` re-keys `User` in one transaction (Prisma's default `ON UPDATE CASCADE` carries Position/History/Trade/Investor/Snapshot for free; only the FK-less `PriceHistory.updatedBy` needs an explicit update), refuses to run on any surprise (non-cascading FK, missing source, occupied target), and writes an audit that `--rollback` replays. Rehearsed twice on a fresh `db:sync` copy (apply → verify → rollback → verify), then cut over in an order that guarantees no dev-token request can write mid-switch: backend keys via GitHub secrets + `sync-backend-env.yml` (which now also syncs the two Clerk keys) → remap on prod → Vercel publishable key + no-cache redeploy. Prod-side setup that clone-instance doesn't carry over: five DNS-only CNAMEs in Cloudflare (Domain Connect failed; manual), Google OAuth client in its own GCP project published to _In production_ (no logo → no review), a GitHub OAuth App, both pointed at `https://clerk.foliobuddy.xyz/v1/oauth_callback`. Two side quests worth remembering: Coolify's env API needs a token with `write` (read+deploy gives a 403), and the first backend rebuild died at `tsc` on the 2 GB host — a retry, not a code fix. Lessons: never let an auth provider's user id double as your primary key without a rehearsed re-key path; keep the dev instance forever (prod keys refuse localhost); and put every prod secret behind `gh secret set` + a sync workflow so nobody has to type an `sk_live_` into a browser. Narrative: `docs/solutions/2026-08-17-clerk-dev-to-prod-user-id-remap.md`; runbook: `DEPLOYMENT.md` → "Auth (Clerk)".
- [x] **Current-drawdown MDD (YTD) + Portfolio hero parity:** the MDD stat now answers "how far below this year's high am I right now?" instead of "what was my worst YTD peak-to-trough decline?" — `calculateCurrentDrawdown()` takes the YTD snapshots plus the live value, finds the year's high, and measures the current decline from it, so recovering to a new high resets the stat to 0.00% instead of preserving an old scar. The label became **MDD (YTD)** to make the window explicit; MDD (1D) keeps its original definition (largest single-day drop since Jan 1) and stays Dashboard-only. Both stats live in one shared `useDrawdownStats()` hook in `usePortfolio.ts` feeding the Dashboard Net Worth strip and the Portfolio hero, which grew from 4 to 5 desktop columns (YTD Start, MDD (YTD), Exposure, Positions, YTD P&L). Lesson: drawdown percentages are scale-invariant, so the same unscaled snapshot series serves both the investor-filtered net worth view and the full portfolio view — one hook, no per-page math.
- [x] **Global value privacy + readable allocation headers:** the four allocation cards no longer squeeze their total into the title line — each keeps the full title intact and puts the parenthesized dollar total directly underneath, with hover detail on its own reserved row. The eye moved from the Dashboard header into `AppShell`, immediately after the currency selector, and its persisted Zustand state now masks read-only monetary text across every route: Dashboard charts and hero, Portfolio summaries/tables/native-currency sublabels, Trades lenses/tape/dialogs, History, Investors, and import previews. Editable amount fields, percentages, counts, quantities, and chart shapes remain useful. A shared reactive `useMoneyFormatter()` was safer than DOM text replacement and ensures chart copies inherit the current state; the store also migrates the first Dashboard-only localStorage key. Lesson: privacy is only trustworthy when it covers secondary surfaces and route changes too — axes, hover text, dialogs, and native-currency labels can leak just as much as the headline.
- [x] **Shareable dashboard charts + percentage lens + MDD:** Portfolio Value now has a compact `$`/`%` switch; dollars remain the default, while `%` rebases the selected range to 0 so the same chart can answer performance questions without reaching for the benchmark card. Every dashboard chart card — the two time series and all four allocation donuts — now has one quiet copy action that writes a high-resolution PNG directly to the clipboard. The exported card keeps the active lens, period, title, and legends but omits the copy icon itself. Real browser QA caught two failures that unit tests could not: Recharts' draw animation let an immediate copy freeze a half-drawn or empty path, and skipping font embedding produced black text artifacts. The durable fix was to make the SVG plots synchronous and let `html-to-image` capture the live card directly. The Net Worth strip also gained **MDD**, defined in its help tooltip as the largest YTD peak-to-trough decline; it is calculated from YTD snapshots plus today's live value and displayed as a negative percentage. Lesson: clipboard success is not proof that the copied pixels are useful — read the image back and inspect it.
- [x] **Allocation donuts re-fit for an equity-heavy book:** the four donuts were tuned when crypto dominated, so the "By Detailed Asset" chart only ever broke _crypto_ down by symbol — equities and cash were single blobs. Once the book rotated to 52% equities / 42% cash / 6% crypto, that chart's default "All" view collapsed into a near-duplicate of "By Asset", and the biggest exposure (equities) had zero per-ticker visibility. Fixes, all in `AllocationCharts.tsx`: the detail chart now defaults to **Auto**, which follows the largest bucket (resolved at render time from `categoryAllocation[0]`) and self-adjusts through any future rotation — `All`/`Crypto`/`Cash`/`Equities` stay as manual options; equities now get the same sub-2% "Other" rollup crypto always had (so a many-ticker book stays readable); clicking a slice in "By Asset" drills the detail chart into that bucket (`onSliceClick`); and "By Storage" splits the misleading single "CEX 39%" slice into **CEX Cash** vs **CEX Crypto** (most of that 39% was stablecoin dry powder parked on exchanges, not crypto exposure), then rolls sub-3% custodians into "Other" via `groupSmallStorageSlices`. Considered but dropped on the owner's call: grouping all unit trusts into one storage slice (kept individual brokers + the "Other" rollup) and renaming the chart to "By Custodian" (kept "By Storage"). Lesson: a chart whose breakdown dimension is hardcoded to one asset class silently rots when the allocation rotates away from it — make the "interesting" dimension follow the data (the dominant bucket), not a one-time assumption baked in at design time.
- [x] **Broker-level storage donut:** the Dashboard By Storage chart now splits brokerage holdings by exact broker/storage location instead of hiding them inside one "Broker account" slice. It still keeps CEX, Bank, Onchain, and Onchain Ledger as broader buckets, and uses an extended storage palette so extra broker slices do not immediately repeat colors.
- [x] **Expanded sticky summary headers:** `PageActionHeader` now supports an optional body section, so the useful "you are here" pane stays visible while long pages scroll. Portfolio pins the portfolio hero stats, Trades pins the Review/Ticker/Monthly lens tabs, History pins Total/Automatic/Manual counts, and Investors pins Total Investors/Allocated Stake/Total Current Value. Dashboard deliberately keeps the Net Worth hero in the normal scroll flow. Lesson: when the sticky region grows, make one shared bordered/backdrop wrapper own the bottom line so nested summary blocks do not double-border or fight the app shell offset.
- [x] **Audit follow-up for sticky/data-entry UX:** Dark primary indigo was nudged from `234 89% 67%` to `234 89% 62%` so white primary-button text clears AA contrast. Add/log dialogs now have screen-reader descriptions, the form mode switches use plain pressed segmented buttons instead of incomplete ARIA tabs, shared Radix tabs render as 44px mobile targets, and creatable-select focus moved from raw `autoFocus` to user-triggered ref focus. Lesson: measure contrast and tap targets in the browser, because the class name is only a promise until layout proves it.
- [x] **Comma-formatted amount inputs:** editable finance fields now behave the way money brains expect: type `10000`, see `10,000`, while the component still stores raw `"10000"` for calculations and API payloads. This runs through one shared `FormattedNumberInput` used by position amounts/costs, add/reduce adjustments, trade prices/quantity, snapshot values, investor capital, perp exposure, and NAV updates. Lesson: never let display commas leak into `parseFloat()` state; format at the edge and keep the data plain.
- [x] **Creatable storage dropdown options:** the old "Others" escape hatch is gone from position storage dropdowns. Exchanges, wallets, brokers, and banks now have a "+ Add new ..." row; once you add a name, it is selected immediately and persisted in localStorage for that storage bucket. Lesson: Radix Select can emit one last empty value after a create-style option closes, so the parent handler needs to ignore empty values or it will quietly wipe the freshly-created selection.
- [x] **SPX default benchmark + Yahoo history hardening:** the Portfolio % vs Benchmarks chart now defaults to BTC, ETH, and SPX. The SPX label uses Yahoo `SPY` as its provider series because the production host returns empty/error responses for Yahoo's index symbol `^GSPC`, while SPY history is reliable and tracks the same S&P 500 benchmark well for normalized percentage comparisons. The Yahoo provider still fetches historical data through `yahooFinance.chart()` before falling back to the raw chart endpoint. Lesson: a benchmark chip is a product choice as much as a ticker choice; on production, the durable series matters more than the prettiest symbol.
- [x] **Provider-aware dashboard benchmarks:** the Portfolio % vs Benchmarks chart can now add TradFi/index lines as well as crypto. BTC/ETH still use CoinGecko, while custom benchmarks store `provider` + `providerAssetId`; SPX is a first-class preset, with SPY/QQQ available as ETF examples. Demo mode mocks both the search result and price history, so `/dev/demo` is useful for checking the flow without a backend. Lesson: a benchmark is really a price series, not a coin. Once the UI thought in providers, SPX stopped being a weird exception.
- [x] **Allocation chart title totals:** the four dashboard donut cards now show compact USD totals in the title. Portfolio-wide donuts show total owned value, while Cash Breakdown shows total cash value and includes both fiat cash and stablecoins.
- [x] **Detailed allocation category drilldown:** the By Detailed Asset donut now has an `All / Crypto / Cash / Equities` selector. All preserves the old overview, while category selections switch to symbol-level breakdowns inside that bucket. Lesson: the same chart can stay overview-friendly by default and still answer "what exactly is inside this bucket?" without adding another card.
- [x] Cash taxonomy refresh: the old Stables add-position flow is now Cash, with Type = USDT/USDC/USDe/FDUSD/DAI/Cash (fiat), storage support for Broker account and Bank, shared broker options with Equities, and Cash-labeled portfolio/dashboard groupings
- [x] Exposure calculation widened from crypto-only to total market-risk exposure: all owned non-stable/non-cash assets plus local perps, excluding custody
- [x] Local-only `/dev/demo` route for authenticated UI testing with mocked API responses; lazy-loaded in dev so mock data does not ship to production bundles
- [x] Stateful demo-mode portfolio sandbox: `/dev/demo/portfolio` now supports in-browser add/edit/delete/import testing and resets on refresh
- [x] Position edit UX overhaul: `Add/Reduce Position` inside the existing pencil flow, with auto cost-basis handling and Old/New comparison table
- [x] Dashboard stat row refinement: owner investor selected by default when present, plus clickable `Exposure` card between YTD P&L and Live Positions
- [x] Security hardening: protected position/trade/investor mutations now enforce ownership on update/delete paths
- [x] WebSocket CORS hardening: exact origin matching instead of prefix matching
- [x] Major refactor: extract backend utilities (logger, constants, pagination, tradePnL) with unit tests
- [x] Major refactor: split large frontend components into focused modules (9 new components)
- [x] Add structured logging replacing all console.log, rate limiting, Prisma indexes
- [x] Add optimistic deletes, pagination hooks, lazy-loaded routes
- [x] Add Prettier + ESLint config, GitHub Actions CI
- [x] Database migration from Railway Postgres to self-hosted Coolify/DigitalOcean
- [x] Backend migration from Railway to Coolify (Docker container on same DO droplet)
- [x] Copy/paste for trades with bulk import API endpoint
- [x] Edit/delete action buttons per trade row
- [x] Unified copy format across Portfolio, Trades, and History tabs
- [x] Copy/paste positions between accounts with JSON format
- [x] Real-time WebSocket updates with Socket.io
- [x] Dark mode with system preference detection
- [x] Keyboard shortcuts for power users
- [x] Sentry error tracking for production monitoring (frontend + backend)
- [x] Integration tests for route handlers (positions, trades, snapshots — 23 tests incl. 6 custody-specific)
- [x] Local Postgres via Docker with production data sync script
- [x] CSV export buttons on Portfolio and Trades pages
- [x] Responsive mobile design (iOS HIG-inspired) with column toggle, touch targets, overflow menus
- [x] Colored accent section headers (Crypto=blue, Cash=green) with icons on CollapsibleCard
- [x] Trade stats card redesign: expectancy, R:R ratio, visual win rate bar, avg win/loss comparison, best/worst trades
- [x] P&L by Ticker card: aggregated per-ticker stats (trades, win rate, total P&L) with click-to-filter, collapsible
- [x] Trade Analytics + P&L by Ticker cards collapsible by default (using CollapsibleCard)
- [x] Hover tooltips with formula definitions on trade stat metrics
- [x] Trade form defaults: entry date = 5 days ago, exit date = today (optimized for logging closed trades)
- [x] Frontend-only dev mode: point VITE_API_URL at prod Coolify backend (localhost:4000 in ALLOWED_ORIGINS)
- [x] Benchmark chart fix: BTC/ETH lines now normalize from portfolio start date, with binary search and dynamic thresholds
- [x] Chart UI polish: 0% reference line on benchmark chart, starting value reference on portfolio chart, end-of-line value labels
- [x] Chart loading indicators: centered "Loading..." overlay when switching time periods (uses `isFetching` for refetch detection)
- [x] Dashboard stat cards: "Live Positions" + "Closed Trades" as clickable links, compact 4-column layout, inline YTD %
- [x] Simplified theme toggle: removed "system" option, light/dark only
- [x] Configurable rate limiting: `RATE_LIMIT_MAX` env var (10000 for dev, 200 default for prod)
- [x] Pie chart color diversity: maximally distinct hues per chart slice, avoiding benchmark line colors
- [x] Custody positions: "Held for Others" section — track crypto held for other people, excluded from net worth/P&L/snapshots, checkbox+dropdown UX with localStorage name persistence
- [x] Dashboard UI refresh (inspired by Variant community references): gradient fill on portfolio value chart (LineChart → AreaChart), allocation charts reworked to donut + side legend layout with center labels, clickable legend percentages recalculate for visible items, Net Worth card gradient upgrade, "vs 30D ago" period comparison on Net Worth card
- [x] Rebrand from "PA Portfolio" to "FolioBuddy": new growth-chart SVG logo (favicon + sidebar icon), updated all user-facing text, package scope → `@foliobuddy/*`. GitHub repo renamed to `foliobuddy`.
- [x] **14-item architecture improvement sweep:**
  - Domain constants (AssetCategory, StorageType, TradeDirection, etc.) replacing magic strings
  - Generic TTLCache utility with LRU eviction (priceService 528→355 lines)
  - Consolidated portfolioService with single `getOwnedPositions()` + `Promise.all`
  - PriceHistory cleanup cron (90-day retention, daily 2am UTC)
  - Optimized `updatePositionValues` — filters by changed asset IDs only
  - Removed startup ALTER TABLE hack
  - Cleaned up YTD debug logging
  - API versioning (`/api/v1` with backward-compat legacy routes)
  - Frontend type extraction (`api.ts` split into `api.ts` + `types.ts`)
  - Shared types package (`@pa-portfolio/shared`)
  - WebSocket URL fix (removed hardcoded Railway fallback, env-var based)
  - Frontend unit tests (24 tests for hooks + key components)
  - Playwright E2E smoke tests (health, app load, auth redirect)
  - Deploy workflow health check with timeout
- [x] Clickable snapshot rows: entire AUTOMATIC row toggles expand/collapse, not just chevron
- [x] **Design overhaul (impeccable critique → 9-skill execution):**
  - Indigo-tinted color palette replacing stock shadcn/ui grays (light + dark modes)
  - Plus Jakarta Sans + JetBrains Mono fonts via Google Fonts
  - Net Worth Card: borderless hero section with large typography (removed gradient Card)
  - Dashboard/History stat strips replacing Card grids (borderless flex layout)
  - Sidebar: Linear-style tinted active state with border accent (removed solid block)
  - Shimmer skeleton loading states on all pages and chart components
  - HelpTooltip component on finance-specific labels (YTD Start, Exposure, CEX, etc.)
  - Improved empty states: icon + heading + descriptive text + CTA button
  - Emerald profit colors, thinner scrollbars, `.impeccable.md` design context
- [x] **Dashboard polish (critique follow-up):**
  - Merged stat strip into NetWorthCard (6-column grid with HelpTooltips, investor label)
  - PerformersCard restyled borderless (no Card wrapper, divide-y list)
  - Allocation chart hover: replaced Recharts Tooltip with inline header info (avoids overlap)
  - Benchmark chart: fixed Portfolio legend color to #64748B slate (matching line)
  - Staggered fade-in-up entrance animations on Dashboard, History, Investors
  - Normalized all page headers to `text-2xl font-bold` with `size="sm"` buttons
  - Animated number tickers (`useAnimatedNumber` hook) for Net Worth, P&L, Cost Basis values
  - Compact dollar formatting (`compactUsd`) on allocation chart hover to prevent truncation
- [x] **Allocation charts split for equities (4-up):**
  - Added new high-level "By Asset" donut (Crypto / Equities / Cash) using `bucketFor()` over `categoryGroup()` — both `EQUITY` and `UNIT_TRUST` fold into Equities, while `STABLECOIN` and `CASH` display as Cash
  - Renamed the original detailed donut to "By Detailed Asset" — now also bundles Equities (alongside the Cash bundle), so a portfolio with many small equity tickers stays readable
  - Layout: `grid sm:grid-cols-2 lg:grid-cols-4`. At lg+ the legend stacks below the donut so labels fit in narrow cards (`flex-col sm:flex-row lg:flex-col`)
  - Hover label moved to its own line directly under the card title with `min-h-[16px]` reserved — fixes the truncation/congestion in the title row and stops the donut shifting on hover/leave
  - Lesson: when adding a wider grid breakpoint inside cards that have donut + side legend, recheck whether legend labels still fit at the new column width before shipping. The intermediate "row of 4 with side legend" state truncated every label.
- [x] **Max chart range fix:**
  - `getDateRange('Max')` now sends an explicit `all=true` flag to `/snapshots/performance`, and the backend treats that as "all snapshots" instead of defaulting to 30 days.
  - Lesson: an empty query object is not a mode when the route has defaults. Name the intent in the request, especially for dashboard range selectors where "Max" and "default" mean very different things.
- [x] **Richer dev demo data for chart and allocation testing:**
  - `/dev/demo` now seeds a longer all-time performance curve from 2024 through June 2026 and the mock `/snapshots/performance` endpoint filters by `days`, `from`, `to`, and `all=true`, so the Max selector can be tested against visibly older points.
  - Seeded positions now cover crypto, equities, unit trust, stablecoins, USD/SGD cash, NFT/angel-style alternatives, CEX, DeFi/onchain, bank, brokerage, and custody. This gives the allocation donuts and Portfolio section grouping a better little workout.
  - While validating, chart dot renderers got stable keys and portfolio collapsible headers were adjusted to keep tooltip/action buttons outside trigger buttons, clearing noisy React console warnings.
- [x] **Impeccable audit cleanup pass:**
  - Chart colors moved from literal hex strings to theme-aware OKLCH CSS variables, with separate foreground tokens for benchmark labels and chips. The charts still feel like FolioBuddy, but now the palette belongs to the design system instead of each component freelancing.
  - Profit/loss colors now use contrast-safe foreground tokens, and import/live-row success states reuse those semantic classes instead of hard-coded green/red utilities.
  - The old colored side-stripe accents are gone. Portfolio sections and sidebar active state now use full hairline borders plus subtle surface tints, which keeps the affordance without the banned stripe pattern.
  - Mobile hit areas were hardened across shared buttons, help tooltips, sortable table headers, allocation legends, and dense row actions. The sneaky bit: a `w-11` class can still render narrower inside a flex/table cell unless the button also has `shrink-0`.
  - React Doctor is back to a 99/100 advisory score with only the known demo-mode `apiMockReady` false positive. The previous array-index key warnings were cleaned up with named skeleton keys and timestamp-based chart dot keys.
  - Lesson: verify touch targets from rendered bounding boxes, not from class names. The class can say 44px while layout says "nice try."
- [x] **Impeccable context migration documented:**
  - Current impeccable reads `PRODUCT.md` for strategic context and optional `DESIGN.md` for visual-system details. The older `.impeccable.md` file was a legacy format, not a separate Claude-only source of truth.
  - AGENTS/CLAUDE now say not to recreate or maintain both files. If an old tool asks for `.impeccable.md`, point it at `PRODUCT.md` or update that tool; symlinks add Windows/Git friction without much benefit here.
- [x] **Editable storage location menus:**
  - Broker, exchange, wallet, and bank dropdowns show row-level pencil/trash controls only for custom saved options. Defaults are protected and cannot be edited or removed from the menu.
  - Brokerage defaults are standardized across equities and cash broker storage as alphabetized `FSMOne`, `IBKR`, `Tiger`, and `UOB KH`; cash bank storage uses alphabetized `Citi`, `DBS`, `SCB`, `Trust+`, and `UOB`.
  - Cash (fiat) now has a storage-type validity guard in `PositionForm`, so switching Type cannot leave the location dropdown showing crypto-only wallet/exchange options.
  - Shared Radix `SelectContent` now lets the popper viewport size to option content and sit above dialog layers, fixing dropdown menus that looked open but were visually clipped behind the next form fields.
  - `positionOptions.ts` now ignores the old `__managedBuckets` flag and treats localStorage as custom-only again, so defaults always merge back in while user-added entries remain manageable.
  - Lesson: if a list contains product defaults and user customizations, keep those concepts separate in storage and UI. Otherwise a convenience edit affordance can accidentally make the product's vocabulary mutable.
- [x] **No-mistakes baseline cleanup:**
  - Demo mode still installs the browser fetch mock before rendering child routes, but the readiness flag now flips on a short timer after installation. That keeps React Query from racing the mock while satisfying the `set-state-in-effect` lint rule.
  - `FormattedNumberInput` moved its pure sanitize/format helpers into `formatted-number-input-utils.ts`, so the component file only exports the component and Fast Refresh stops complaining.
  - `@foliobuddy/shared` now has a lightweight `build` script (`tsc --noEmit`), so the root workspace build no longer fails on the source-only shared package after backend/frontend have already built.
  - Repo-wide Prettier was applied as a separate hygiene sweep, and `scripts:check` now uses a portable Node wrapper that still runs `bash -n` when Bash exists but skips cleanly on Windows without a WSL distro. Lesson: formatting debt is harmless until a gate asks the whole repo to be clean, then suddenly it becomes everybody's chore.
- [x] **Equities grouped by broker:**
  - The Equities card now defaults to grouping positions by broker/fund platform, with a persisted `By Broker` / `By Type` header toggle for switching back to the Stock/ETF vs Unit Trust split.
  - Unit trusts stay inside their broker group and carry a small `Unit Trust` badge, so the broker view answers "what do I hold at each place?" without hiding the fund type.
  - Lesson: when a table has dynamic group counts, do not call sorting hooks inside a loop. Use one shared sort state for the grouped view, then regroup the sorted rows by stable broker keys.
- [x] **Portfolio numbers refresh on tab focus:**
  - Dashboard, Portfolio, performer, performance-history, and benchmark queries now opt into React Query focus/reconnect refetches while the global default remains calm for the rest of the app.
  - This means stale money figures pull fresh calculations when Chrome regains focus, even if the WebSocket path was disconnected or missed an update.
  - Lesson: real-time push is lovely, but portfolio software also needs a boring recovery path for the moment a user returns to a sleepy browser tab.
- [x] **Money rules and asset catalog guardrails:**
  - Core position value math and add/reduce cost-basis math now live in pure helpers instead of being hand-calculated inside route/form code. The frontend `PositionForm` uses `positionFormMath.ts` for display previews and the shared `applyPositionDelta()` helper for submit-time updates; the backend uses its local `domain.ts` copy for persisted value/P&L fields.
  - Generic global Asset catalog edit/delete routes now require `ADMIN_USER_IDS`, while user-level NAV/refresh flows require the authenticated user to actually hold the asset. `GET /assets/:id` also filters included positions to the current user, because assets are global but holdings are private.
  - Production boot now warns when `ADMIN_USER_IDS` is empty. That keeps the secure default (403 for global catalog writes) while making a missing deploy env var visible in logs instead of silently surprising the operator.
  - CI now treats formatting as a real gate again and runs a TypeScript-parser-based `domain:check` so duplicated backend/shared constants cannot quietly drift.
  - Lesson: portfolio apps need the browser to be helpful, but the durable money rules and ownership boundaries should be boring, centralized, and tested.
- [x] **Scheduler/WebSocket reliability coverage:**
  - `scheduler.test.ts` now pins the price-refresh fanout path: refresh provider prices, broadcast the global price update, recalculate changed positions, then send portfolio updates only to users holding changed assets.
  - `socketService.test.ts` pins the two backend event contracts (`prices:updated` and `portfolio:updated`) without needing a live Socket.io server.
  - `socketService.integration.test.ts` adds the live harness: real Socket.io clients authenticate through mocked Clerk verification, price broadcasts reach all clients, portfolio broadcasts stay scoped to the target user room, and missing auth is rejected.
  - `useWebSocket.test.ts` covers frontend reconnect status transitions plus price and portfolio query invalidation.
  - Lesson: real-time features deserve boring unit coverage around the event contract and fanout criteria. The browser can miss a push; the backend should at least be predictable about what it emits.
- [x] **PositionForm extraction pass:**
  - The 2k-line `PositionForm.tsx` gave up its add/reduce editor, cost-basis inputs, storage-location inputs, and shared form union types to small focused files: `PositionDeltaEditor.tsx`, `PositionCostFields.tsx`, `PositionStorageFields.tsx`, and `positionFormTypes.ts`.
  - The parent still owns API mutations, submit validation, and cross-field state. The extracted pieces are intentionally dumb renderers with typed callbacks, which keeps the refactor safe and leaves a clearer path for future form slicing.
  - Lesson: split the UI surface before splitting the state machine. Once the visual chunks are named, the next extraction has somewhere obvious to land.
- [x] **Dependency audit cleanup:**
  - The npm audit pass upgraded Vite to 8.0.16, `node-cron` to 4.2.1, and removed the stale `@types/node-cron` shim because v4 ships declarations through package exports.
  - ExcelJS stayed on 4.4.0, but root `package.json` now overrides its transitive `uuid` dependency to 11.1.1. That is safer than npm's `audit fix --force` suggestion, which would downgrade ExcelJS to 3.4.0 just to escape the advisory range.
  - Lesson: audit output is a triage queue, not a script to obey blindly. Prefer small, explainable upgrades and verify the affected code path instead of accepting force fixes that change product behavior.
- [x] **Position add/reduce history:**
  - The portfolio line-item detail dialog now has a concise Position History ledger. It starts with the original entry, then lists adds/reductions chronologically with amount + implied price on the left and the resulting quantity/average price on the right.
  - Backend persistence now has a `PositionHistory` table. Delta edits include `positionDelta` metadata, and the backend checks that metadata against the submitted next totals before updating the position and writing the history row in one transaction.
  - The latest add/reduce ledger row can now be canceled from the detail dialog. `DELETE /positions/:id/history/:historyId` restores the row's previous quantity and average cost, recalculates value/P&L fields, and deletes the row in one transaction. Funded adds tag the target add row and paired cash-pile reduce row with one `operationId`, so canceling the mistaken add also restores the cash pile. It refuses older rows, manual reset rows, linked rows with newer follow-up history, and rows whose next totals no longer match the current position, because undoing those safely would require replaying every later add/reduce.
  - Manual `Edit Totals` now creates a `mode='reset'` boundary when it changes quantity, average cost, or asset. Old add/reduce rows are preserved but collapsed under "Previous history before manual correction"; the visible active ledger restarts from the reset baseline. That is better than deleting audit history and less misleading than pretending old adds/reductions still explain the current cash pile.
  - Lesson: once an aggregate field becomes editable through both "correct the total" and "record a transaction-ish change," the app needs to preserve intent, not just the final numbers.
- [x] **Reduce-tab parity (sale proceeds + Fund To):**
  - `Reduce` now mirrors `Add`: the same Total/Avg pair (optional, labelled as proceeds) and an optional `Fund To` cash pile. Proceeds never touch the average cost — they are stored as `PositionHistory.proceedsUsd` and, with a pile linked, credited to it as a paired `add` row sharing the reduce row's `operationId`, so cancel restores both sides.
  - The picker reuses `fundingCashPositionId` in both directions (debit on add, credit on reduce) instead of adding a second field; the backend derives direction from `positionDelta.mode`, rejects proceeds on add and a pile on reduce without positive proceeds, and treats empty piles as valid destinations.
  - The adversarial review pass earned its keep. It caught that a custody ("held for others") position could deposit proceeds into an owned pile — minting net worth with nothing offsetting it, because custody rows are excluded from totals — so both the API and the picker now refuse to link a pile to a custody row. It also flagged that the pile was read outside the transaction and written back as an absolute total (a lost-update race that the original funded-add path already had), so `PUT /positions/:id` now runs `Serializable` with the pile read inside it, and a `P2034` collision maps to a retryable 409. And it found that a full exit (reduce to exactly zero) had always been rejected by the update schema's `positive()` quantity, which would have made the headline "sold everything" case fail; the update path now allows zero.
  - Lesson: a "sell" is two ledger moves (position down, cash up) plus one fact (what it fetched). Keeping the average-cost math untouched and recording the fact separately gave honest realized P&L without rewriting the basis engine.
  - Former limit, resolved 29 October 2026: fiat cash used its creation-time FX quote. See the current cash FX contract above.
  - Follow-up: a reduce that lands on zero used to leave a `0 · $0 · $0` row behind. An explicit quantity of 0 on `PUT /positions/:id` now deletes the position inside the same transaction (its ledger cascades away; the linked cash deposit stays), the demo mirrors it, and the Old/New preview warns before you commit. Trade-off accepted: closing a position forgets its sale record, because the only place that ledger was reachable from was the row itself.
- [x] **Local-currency equity search + local price hints:**
  - Yahoo search was technically working, but only inside a too-small USD/SGD worldview. Kioxia was the obvious failure: searching by name surfaced OTC tickers and European cross-listings while the Tokyo listing (`285A.T`) was filtered out because `.T` was treated as unsupported instead of Japan/JPY.
  - `YahooFinanceProvider` now understands Singapore (`.SI`/SGD), Japan (`.T`/JPY), Taiwan (`.TW`/`.TWO`/TWD), Korea (`.KS`/`.KQ`/KRW), and Oslo (`.OL`/NOK). Search fans out across US/JP/TW/KR/NO, numeric ticker lookups try the Asian suffixes, short alphabetic ticker lookups try `.OL`, and result ranking pushes primary local exchanges above OTC/Frankfurt/Stuttgart/Munich/Hamburg cross-listings. The Kioxia and Oslo cases are pinned in unit tests.
  - FX refresh now keeps USD/JPY, USD/TWD, USD/KRW, and USD/NOK beside USD/SGD in the existing `FxRate` table. Portfolio rows still show the selected app currency as the main price, but non-selected native currencies get a smaller second line like `(SGD 65.00)`, `(JPY 2,400)`, or `(NOK 21.00)`.
  - Add Position now uses the same native-currency signal for cost inputs: selecting Kioxia (`285A.T`) changes Total/Average Cost to JPY, and selecting Samsung (`005930.KS`) changes them to KRW. The database still stores USD; the form converts through the USD→native FX map before saving.
  - Review follow-up: fallback JPY/TWD/KRW/NOK rates are allowed for display hints only. Creating a non-USD listed-equity position, editing one, or adding to one now waits for a real FX rate before persisting cost basis, so fallback estimates cannot permanently skew average cost or P&L.
  - Average cost now follows current price in the table and line-item summary: show the base display currency first, then the local/native price in brackets underneath. Total cost and market value stay single-currency to keep the table from getting noisy.
  - Quantity display now trims noise too: `85.0000` becomes `85`, `50,000.0000` becomes `50,000`, while fractional shares, unit-trust decimals, and small crypto balances still keep meaningful precision. The data and edit forms keep the raw values; this is a read-only display cleanup.
  - Lesson: "support equities" is not the same thing as "support US-style tickers." Yahoo's symbol suffixes carry market and currency meaning, and filtering by currency can quietly erase the primary listing before the UI ever gets a chance to rank it.
- [x] **Impeccable audit remediation (multi-agent pass):**
  - Ran `/impeccable:audit` (score 13/20) then fixed every verified finding across 31 files in five themed commits: `fix(a11y)`, `fix(theme)`, `perf`, `refactor`, `fix(ui)`. The audit and the fixes were both fanned out across agents, with an adversarial verifier re-reading each finding against the real code — that pass caught 6 false positives (e.g. a "missing aria-expanded" that Radix already injects through `asChild`, a "O(n) scan" that was actually O(1) tail access) before they wasted any edits.
  - The keystone fix is a reusable contrast pattern: `text-warning`/`text-info` failed WCAG AA in light mode because Tailwind mapped them to the bright base token. Rather than darken the base (which `bg-warning/10` fills depend on), `index.css` now adds unlayered `.text-warning { color: hsl(var(--warning-foreground)); }` / `.text-info { ... }` overrides — mirroring the existing `.text-profit`/`.text-loss` trick. So semantic-state **text** uses the darker AA-safe foreground variant while **fills** keep the base token. The convention now: never use raw amber/green/blue palette classes for semantic state; use the token, and it flips light/dark correctly.
  - Two deferred items were re-verified as genuine skips: a WebSocket invalidation debounce (React Query already batches the calls; a debounce would only add latency against a 60s server cadence) and a dual-grid `aria-hidden` (the inactive responsive grid is already `display:none`, so it's out of the accessibility tree — no double announcement).
  - Lesson: an audit finding is a hypothesis, not a fact. Re-reading the cited code before editing turns "plausible bug" into "confirmed bug or false positive," and on a money UI the false positives are the expensive ones.
- [x] **Trades page split (god-component extraction):**
  - `Trades.tsx` was 1095 lines (over the 800 ceiling). Split into `tradeClipboard.ts`, `TradeDetailDialog.tsx`, `TradeTable.tsx`, and `TradeTapeSection.tsx`, leaving the page at 447 lines. Same recipe as the earlier `PositionForm` pass: pure helpers to `.ts`, dialogs/sections to their own `.tsx`, and all shared state (filter, editing/deleting trade, highlight id) plus the four page-level dialogs stay in the parent.
  - Verified behavior-preserving the boring way: typecheck, 55/55 tests, production build, and a live demo smoke that exercised the cross-component callback bridge — clicking Edit inside the extracted detail dialog still closes it and opens the page-level edit form. `PositionForm` (steps 1–4) and `PositionTable` (steps 1–3) have ready extraction plans but were left alone; they read fine today.
  - Lesson: when a refactor's screenshot tooling flakes (CDP capture timed out twice), don't conclude the page is broken — query the DOM directly. `document.querySelectorAll('[role="dialog"]')` confirmed the Edit handoff in one call when the camera wouldn't.
- [x] **Windows CRLF vs. Prettier gate:**
  - With `core.autocrlf=true` and no `.gitattributes`, every file is CRLF on disk, so `npm run format:check` fails **locally** on ~50 files (most untouched) while CI on Linux passes because git commits LF. This looks alarming but is purely environmental.
  - To check only real formatting (not line endings) on changed files: `npx prettier --check --end-of-line auto <files>`. To fix real issues without flipping the whole repo's EOL: `npx prettier --write --end-of-line auto <files>`.
  - Lesson: a red local `format:check` on Windows is usually CRLF noise, not a regression. Verify with `--end-of-line auto` before chasing it; a real `.gitattributes eol=lf` cleanup is a separate, repo-wide change.
- [x] **Production-scale local QA caught export and validation bugs:**
  - The sanitized scale seed plus real local API pass now covers 60+ positions, 240 trades, 390 snapshots, 5 investors, copy flows, export headers, signed-out auth, benchmark add/remove, high-risk dialog open states, mobile navigation, and browser console/network failure checks. The durable evidence lives in `docs/qa/2026-06-23-real-local-scale-qa.md`.
  - Final scale-QA caught one more shared dependency: Dashboard benchmark history still tried live CoinGecko even though the local DB already had BTC/ETH `PriceHistory`. `priceService.getAssetHistory()` now falls back to stored history for the same `priceProvider + providerAssetId` when providers fail or return empty, compacted to one point per UTC day. Lesson: "sanitized local" has to be self-contained for read paths too, not only for CRUD data.
  - Excel export failed only when the real export endpoint was exercised: ExcelJS rejects a worksheet literally named `History`. The workbook now uses `Snapshots`, and `export.test.ts` loads the generated XLSX so this can't regress unseen behind a browser download.
  - A negative snapshot value (`-1`) was silently sanitized to `1` by `FormattedNumberInput`, creating a bad manual snapshot during QA. Non-negative formatted inputs now drop leading-negative input instead of converting it to a positive number, and `SnapshotForm` disables submit until the value is greater than 0.
  - Lesson: production-scale QA is valuable because it tests boring seams unit tests often skip — clipboard size, Excel sheet names, attachment headers, route guards, and form sanitizers under realistic data volume.
- [x] **Mobile portfolio layout overhaul:**
  - The portfolio page was rebuilt for phones. The old approach let the wide position table scroll sideways, which on a phone meant pinch-zoom and lost columns. `PositionTable` now swaps its `<Table>` for stacked card rows below `md` entirely — no more horizontal table scroll unless you explicitly tap "All columns."
  - The first mobile pass flattened all owned positions into one broker-grouped list. That made the rows compact but accidentally changed the information architecture: USD cash appeared beside equities under Tiger, while desktop still classified it under Cash. Mobile now preserves the same **Crypto / Equities / Cash → storage/broker/type** hierarchy as desktop and changes only the row presentation.
  - Each card row is one tap to open the detail dialog, with the row actions (Details/Copy/Update NAV/Edit/Delete) tucked behind a single `⋮` menu so the row stays uncluttered and every hit area clears 44px. Two densities are baked in via a `mobileVariant` prop: `focus` (with a Qty·Price·Avg·storage meta line) for ordinary in-section lists, and `compact` (value + P&L only) for the phone portfolio.
  - The hero shrank too: instead of the full four-stat grid, phones get a compact card showing just Total Value, YTD P&L, and an inline Add button. The full grid stays on `sm+`. `PageActionHeader` grew a `stickyOnMobile={false}` switch so the header scrolls away on mobile instead of pinning the compact hero over the list.
  - Content-heavy detail dialogs (position detail) now slide up as a bottom sheet on mobile and revert to a centered modal on desktop — friendlier for thumbs.
  - Section subtotals are now always visible on the secondary group headers (previously only when collapsed), so you can read each broker/exchange's total without expanding it.
  - First-cut follow-up (fixed in the audit remediation below): the mobile single-table view fed only owned positions, so custody and the bulk/perp header actions were briefly desktop-only.
  - Lesson: "make the table responsive" often really means "stop showing a table," but responsive presentation must not silently change classification. Keep the domain hierarchy shared across breakpoints and vary only density, controls, and row rendering.
- [x] **Mobile-layout audit remediation (multi-agent, adversarial):**
  - Ran a 5-dimension technical audit (accessibility, performance, responsive, theming, anti-patterns) of the mobile rebuild as a fan-out workflow: one reviewer per dimension, then an independent skeptic re-read every finding against the real code before it counted. That verification pass earned its keep — it killed one false positive (a "copy success isn't announced to screen readers" flag that didn't apply, because Radix closes the dropdown before the `copied` state flips) and corrected ~9 inflated P1s down to P2/P3.
  - The dominant real issue was one root cause repeated five times: passing `className="h-9 w-9"` / `h-9` next to a shadcn `size="icon"`/`size="sm"` button. `tailwind-merge` lets the className win, so the variant's 44px mobile target silently collapsed to 36px on the per-row `⋮` menu, the mobile Add button, the column toggle, the history-cancel button, and the compact section trigger. Fix: drop the overrides and let the size variants do their job (they already encode 44px mobile, smaller at `sm+`).
  - The genuine P1 was functional, not cosmetic: the perp-exposure editor lived only in the desktop Cash section, but perp still feeds the exposure % shown in the mobile hero — so a phone user saw a wrong number with no way to fix it. Added a mobile overflow menu (Copy All, Add/Edit Perp, Export CSV/Excel, Delete All), which also restored bulk actions that had quietly gone desktop-only; custody now renders on mobile too.
  - Smaller fixes: empty-state `h3`→`h2` (WCAG 1.3.1), a screen-reader label on the "UT" badge, a focus ring on the `CollapsibleCard` trigger, a chevron affordance on the `<details>` summary, and `<alpha-value>` on the profit/loss/warning/info color tokens — without it, opacity modifiers like `border-profit/25` and `bg-warning/15` were no-ops, so the new P&L pill border and the UT badge tint were silently rendering at full opacity.
  - Lesson: the audit lesson reinforced — a finding is a hypothesis, and the adversarial re-read is what separates "the `⋮` button is 8px too narrow on every row" (real, shipped) from "the copy toast isn't announced" (plausible, wrong). A whole cluster of symptoms traced back to one habit (`className` size overrides on shadcn buttons), so the fix stayed small even though the finding count looked large.
- [x] **Adversarial unit-test sweep and boundary hardening:**
  - A complete-source V8 coverage map replaced guesswork, then the suite targeted the places where malformed or stale data could change money: portfolio/snapshot valuation, query boundaries, FX rows, price-provider queues, statement parsing, trade analytics, investor mutations, persisted browser state, sorting, and shared cost-basis math. Repetitive constant/pagination/P&L tests were consolidated into exact invariants and table-driven boundaries; the final suite is 321 tests across 56 files.
  - The sweep found real production bugs. Null cached market values disappeared from allocations and snapshots even when a current asset price existed; null storage and a literal `"default"` location collided; snapshot metrics could divide by zero and mix two BTC/ETH fetch states; local-time year/month boundaries shifted UTC finance records; short trades used long P&L in the agent endpoint; one-sided trade sets mislabeled wins as losses; and `Infinity` profit factor silently serialized to JSON `null` without a declared contract.
  - Resource/state fixes were equally concrete: strict bounded query parsing replaced permissive `parseInt`; CoinGecko IDs deduplicate before batching, 429 retries stop after three retries, abort timers always clear, and malformed payload points never enter caches; investor owner/stake/history/reassignment writes now share serializable transactions; corrupted collapse state self-heals; invalid table values sort last; and non-finite/overflowing cost-basis math is rejected in both backend and shared copies.
  - Verification was deliberately repetitive: five consecutive backend+frontend runs stayed green, builds/typechecks passed, formatting/domain parity passed, lint had zero errors, complete-source V8 statement coverage rose from 37.85% to 60.71% on the backend and from 19.98% to 61.07% on the frontend, and compatible dependency patches restored `npm audit` to zero vulnerabilities (including the `ws` memory-exhaustion advisory).
  - Lesson: coverage percentage is a routing signal, not the goal. A small test that proves an atomic ownership transfer or a bounded retry queue earns its place; a dozen assertions that a constant is “reasonable” do not.
- [x] **News review follow-ups — bounded refreshes, honest ranking, and pinned article fetches:**
  - Post-merge review caught a cluster of small assumptions that were individually plausible but unsafe together. `/news` now limits Yahoo fan-out to the 25 largest portfolio targets, keeps partial successes, and rejects an all-failed refresh so React Query retains the last good page instead of replacing it with an empty state.
  - URL clustering keeps article-identity query parameters while stripping known tracking fields, and corroboration normalizes publisher aliases before counting distinct outlets. Official sites are reduced to a public-suffix-aware registrable domain, public suffixes such as `co.uk` are rejected, and government ccTLD recognition is limited to real two-letter country suffixes.
  - Article enrichment closes the DNS-rebinding gap: every redirect hop resolves and validates all addresses, then Undici connects through a dispatcher pinned to one of those already-approved public addresses while TLS still checks the publisher hostname. The landing page now says recency is one ranking signal rather than claiming it is ignored.
  - Lesson: validating a hostname and then resolving it again is not the same as validating the connection. Likewise, deduplication and corroboration keys are trust boundaries — preserve identity-bearing data and normalize only what is genuinely cosmetic.
- [x] **GitHub Actions lockfile and Coolify credential recovery:**
  - CI failed before type-checking because npm 10.8.2 rejected a root lockfile last rewritten by npm 11; optional peer rows for `@emnapi/core` and `@emnapi/runtime` were missing. The durable fix was to declare npm 10.8.2 as the repository package manager, regenerate the lockfile with that exact version, and prove it with a clean isolated `npm ci` rather than the already-populated local `node_modules`.
  - The simultaneous backend deploy failure was independent: Coolify returned HTTP 401 before starting a build, so the encrypted GitHub `COOLIFY_API_TOKEN` had to be rotated. A red deploy workflow can mean “no build was attempted”; read the first failed step before debugging application code.
  - Lesson: lockfiles are package-manager output, so the generator version is part of the build contract. And credentials need their own failure branch—an API 401 cannot be repaired by rerunning tests or redeploying the same commit.
- [x] **Trade funding-cost tracking:**
  - Trades now carry an optional non-negative USD funding cost. It sits between Quantity and Notes in create/edit, survives clipboard/bulk-import/export/demo workflows, and appears as its own deduction beside Realized P&L in the detail sheet.
  - Closed-trade P&L is deliberately stored net: directional price P&L minus funding cost, with the return percentage recalculated from that net result. Because analytics already aggregate stored realized P&L, total P&L, win/loss classification, ticker dossiers, monthly reviews, and rankings all stay on one consistent definition.
  - Existing rows migrate safely to `0` through a non-null database default. Lesson: transaction costs belong in the central P&L calculation, not as display-only frontend arithmetic, or every downstream analytical view eventually disagrees.
- [x] **Live trade P&L preview:**
  - The create/edit popup shows a compact inline `Net P&L:` amount and return below Funding Cost and above Notes. Typing or clearing funding immediately changes both figures. Long and short directions follow the same formula as the saved result. The Inline option was selected from three isolated prototypes, which were removed after promotion.
  - The summary uses the existing profit/loss colors, money formatting and privacy setting. Incomplete open trades and non-finite calculations show a dash instead of a misleading zero or stale result; the preview needs no asset selection or server request.
- [x] **Trade-save false-negative recovery and truthful deploy checks:**
  - The first real production funding update looked broken: SKHY showed an `Action failed — Request failed` toast, yet a fresh read proved `fundingCost=23000` had committed and net P&L had correctly moved to `-$153,862` (`-15.28%`). The response path failed after the idempotent PUT reached the database.
  - Trade updates now recover from that ambiguous boundary by re-reading the trade and comparing only the fields the caller attempted to write. A full match resolves the mutation as success; a mismatch or failed read preserves the original error. Non-JSON failures also include their HTTP status instead of collapsing to the useless `Request failed`.
  - The investigation caught a second false positive: GitHub Actions slept for 120 seconds and checked `/health`, but Coolify took 6m39s to build commit `916ab3d`; the old container kept answering health checks while the requested release was still building. CI now follows the returned `deployment_uuid` to a successful terminal state and verifies its commit before checking health. The token needs `read` + `deploy`, not `deploy` alone.
  - Lesson: both writes and deployments have an ambiguous “accepted but response lost” boundary. Reconcile an idempotent write against persisted state, and verify the identity of the release—not just the health of whatever instance currently answers.
- [x] **FolioBuddy PWA identity:**
  - The iPhone Home Screen tile showed a generic white `F` because the frontend only exposed an SVG favicon. Safari's saved-site icon needs an explicit 180px Apple touch icon; the favicon is not the controlling asset.
  - The new flat Embrace mark uses two fitted folio leaves to express “folio + buddy” without another chart, coin, or finance arrow. `logo.svg` is the vector master; tracked 180px, 192px, and 512px PNG exports cover Apple and manifest consumers.
  - `BrandMark.tsx` now renders that same master in the desktop sidebar, collapsed navigation, mobile drawer, signed-out screen, and Settings About section. The retired inline growth-chart tile was removed so browser, installed-app, and in-app identity cannot drift independently again.
  - `manifest.webmanifest` now supplies the app name, standalone display mode, theme colors, standard icons, and a separately padded 512px maskable icon so launcher masks do not crop the upper fold.
  - Lesson: treat the favicon, Apple touch icon, and manifest icons as one identity system with different platform contracts. Keep raster exports synchronized with the SVG source, and give maskable artwork a larger safe margin than the ordinary icon.
- [x] **Net Worth single rail and honest drawdown labels:**
  - The seven-stat Net Worth strip became a nine-stat scanline. Wide desktops distribute all nine metrics across one row; narrower screens preserve that same scanline as a horizontally scrollable, snap-aligned strip with stable-width cells rather than wrapping it into a clunky second row. A compact footer keeps the alternate SGD/USD total visible beneath the rail.
  - YTD ATH now reports the highest value across YTD snapshots plus the live value. MDD is finally true maximum drawdown, the largest decline from any running peak to a later trough. MDD (1D) remains the worst consecutive-record decline, while the old MDD (YTD) label is now the accurate DD from ATH: today's distance below the YTD high.
  - `calculatePortfolioDrawdownStats()` derives ATH and all three drawdowns in one pass, with invalid records breaking only the 1D comparison. That keeps a missing daily point from inventing a one-day crash without throwing away the longer peak-to-trough history.
  - Lesson: finance labels are part of the data contract. “Maximum drawdown” and “current drawdown” are not interchangeable just because both are negative percentages.
- [x] **Sonner audit (`/ask-sonner`) — three toast bugs nobody had noticed:**
  - `AppToaster` passed `resolveTheme(theme)` to Sonner. That froze toasts on whatever the OS looked like at first render: with the app set to **System**, an OS dark/light flip re-themed the page (`useThemeEffect`) but the store value never changed, so the toaster never re-rendered. Sonner resolves `'system'` itself and keeps its own `prefers-color-scheme` listener, so the fix is to pass the raw preference through. Verified live by firing a simulated `matchMedia` change into Sonner's registered listener: an already-mounted toast re-themed dark → light → dark in lockstep with `<html class="dark">`.
  - Radix modal dialogs set `body { pointer-events: none }` while open, and Sonner's stylesheet never restores it, so every toast that appeared over an open form (mutation errors, Copy inside `TradeDetailDialog`) was inert — no hover-to-pause, no swipe, and a dead close button whose click fell through to the overlay. `className="pointer-events-auto"` on the Toaster fixes the interaction; a toast click still counts as an outside-click for the dialog (same as before), and the complete answer would be wrapping the Toaster in Radix's `DismissableLayer.Branch`, which needs a direct dependency — deferred.
  - "Copy All" on Portfolio, Trades, and History had an `if (success)` with no `else`, so a denied clipboard write produced total silence while the per-row copy buttons in the very same files toasted `Copy failed`. Same shape as the silent `console.error`-only catch when expanding a snapshot row — that one now toasts and keeps the row collapsed for a one-click retry instead of showing "No positions recorded" for a fetch that merely failed. `ChartCopyButton` now surfaces `copyChartAsPng`'s specific message instead of one generic hint.
  - Follow-up, same day: making toasts interactive exposed the next problem — on phones a bottom toast now sat _on top of_ a bottom-sheet dialog's action buttons and blocked taps instead of passing them through. `AppToaster` moved to `components/layout/AppToaster.tsx`, anchors `top-center` below `sm` (just under the `h-14` header, via a small `useMediaQuery` hook), and is wrapped in Radix `DismissableLayerBranch` so a toast click is no longer an "outside" interaction that closes the dialog beneath it. The Branch only works if it shares the module instance the dialogs use, hence the exact pin on `@radix-ui/react-dismissable-layer` (see `docs/DEPENDENCIES.md`).
  - Lesson: a guide-skill like `ask-sonner` is most useful as an audit checklist, not a reference. The real findings were all at the seams between libraries (Sonner × Zustand theme store, Sonner × Radix body lock) and in the one copy path that didn't copy its sibling's error branch — none of them visible from the Sonner call sites alone. Also: browser `colorScheme` emulation changes `matchMedia().matches` but does not fire `change` events, so OS-flip listeners need a patched `matchMedia` (or a unit test) to exercise.

---

## Final Reflections

Building your own tools teaches you things no tutorial can. You understand why frameworks exist. You appreciate good abstractions. You develop intuition for where bugs hide.

This project started as "I want to see my net worth." It became a full portfolio management system. That's the nature of software—scope creeps because understanding deepens.

The most important lesson? **Ship early, iterate often.** Version 1 was ugly and barely functional. But it worked. Each version got better because I was using it daily and feeling the pain points.

Your portfolio dashboard doesn't need to be perfect. It needs to be _yours_.

---

_Built with TypeScript, Tailwind, and too much coffee. [FolioBuddy](https://github.com/n3moxyz/foliobuddy)._

## September 2026: Daily fund NAVs need their own clock

The Amova SGD Class price was an April statement NAV, while refreshes made it look current. LionGlobal's correct Yahoo ticker lagged the manager by a day. We now check the exact manager share classes hourly and preserve the published native NAV, valuation date, and separate check result. The table and details expose four-decimal NAVs and failures honestly.

This required a small model change: a fund's native NAV is authoritative, and USD plus all broker position values are revalued atomically when FX changes. Rechecking an unchanged NAV never invents a new valuation day. Statement observations have their own history key and cannot overwrite verified automatic quotes. Both Amova broker rows reference the same asset. Unknown funds stay manual. See the daily NAV solution runbook for source identities, migration behavior, rollback limitations and the PostgreSQL integration checks.

Browser failure testing caught a second state problem: the open NAV dialog held an old asset object, and its local error survived closing and opening a different fund. Selecting an asset ID from the current query keeps the dialog's check result fresh. Unmounting it on close resets errors and inputs, while same-fund query updates preserve unsaved statement input. Test the open dialog as well as the row behind it.

## September 2026: Testing without the owner's password

Right after X posts shipped, "is the News tab working?" had no good answer. Every real page sits behind Clerk, an agent must never type the owner's password into the live site, and the dev demo only proves the UI can draw its own mocks: a server or database change never reaches it.

The fix was three doors, none of which needs a sign-in (details in [docs/TESTING.md](docs/TESTING.md)). `npm run sandbox` runs the real app (web, API, and Postgres built by the real migrations) signed in through the existing local bypass, on a sample portfolio of real tickers with invented amounts, from any fresh worktree in one command. The production check (`prod-check.yml`) walks the live site after every deploy and every morning. It gets in the way the repair workflow already did: credentials read from Coolify inside CI and masked, plus read-only agent routes that take the agent key instead of a Clerk session. The demo stays for quick looks.

What we learned:

- **Test data has to be real enough to exercise the feature.** The scale seed's `QA-BTC` tickers can't fetch a price or a headline, so the News tab was untestable locally however the app ran. Real public tickers with invented amounts fix that without putting anyone's holdings in a public repo.
- **A fresh worktree has nothing**: no `.env`, sometimes no `node_modules`. A launcher that installs, finds a database, migrates and seeds is what turns "test it" into a one-liner in every session. Its first run also found that this Mac uses Homebrew Postgres rather than Docker, so it now uses whichever is there.
- **Give agents a pre-approved road to production.** Reading production directly needs a human's OK each time. A checked-in workflow that runs by itself after deploys moves that approval into one code review; the agent then only reads a public, counts-only result.
- **A realistic sandbox pays for itself on day one.** Its first run showed SOL's holding page with X posts but no articles, while BTC, ETH and NVDA each had about thirty. The demo's mocks could never have shown that; it is logged as a follow-up.

### The Page That Remembered One Bad Answer (September 2026)

**Symptom:** the new sandbox showed Solana's holding page with its X posts but no articles, twice in a row, while Bitcoin, Ethereum and NVIDIA pages each had about thirty. The feed's SOL card had articles at the same moment.

**Investigation:** the obvious suspects were wrong. Yahoo tagged Solana coverage `SOL-USD` correctly (29 of 30 items), and a larger request did not strip the tags. A burst test first seemed to show Yahoo throttling with empty answers, but that run had changed the query text; the same queries back to back never came back empty. Thirty spaced samples were all healthy, and twenty minutes later the page itself had 29 articles again. The one bad Yahoo answer could not be caught again, but what made it stick was in our own code: `getNews` cached every successful answer for 15 minutes, including an empty one. That comment even claimed the rule prevented pinning; it only did for errors.

**Fix:** an empty Yahoo answer is cached for one minute instead of fifteen (`TTLCache.set` takes a per-entry TTL), so a stray blip heals on the next load while a truly quiet query still is not re-asked on every request. Relevance did not change, so ordinary-word coins like "Near" still show nothing unrelated. `YahooFinanceProvider.test.ts` pins the rule.

**Lesson:** when a third party returns "success, but nothing", treat it as weaker evidence than real data and let it expire sooner. And don't mistake a changed experiment for a reproduced one.

### Native Costs That Stay Put (September 2026)

Foreign-stock costs looked badly wrong against the broker because we had saved
only USD. Translating those old dollars at today's FX made the local labels look
like original purchase prices. Keeping the USD average after a sale did not solve
that missing native information.

Positions can now retain a native weighted average. Purchases weight native
amounts; partial sales keep that average exactly. The portfolio translates it at
current, dated FX for the main USD cost and position P&L. The original USD ledger
stays available, including copy/import and old history. An unknown historical FX
rate remains unknown.

The IBKR repair screen previews the exact rows, downloads a private backup and
checks the same records again before an atomic native-only update. Its restore
path refuses later edits. Verified order histories retain gross prices, full
statement charges and order IDs, while basis follows the selected portfolio
average. A statement's remaining tax lots and fee treatment can be different;
we must preserve that distinction instead of forcing one number into both roles.

Real Postgres regression checks cover the migration, apply, unchanged USD ledger,
ownership, concurrent-edit refusal and exact restoration. The sandbox includes a
fictional KRW position for sale/edit checks. Local checks and a prepared capture are preparation;
the live portfolio is repaired only after deployment, preview, backup, apply and
independent readback. The [runbook](docs/solutions/2026-09-30-native-cost-reconciliation.md)
documents those boundaries.

### IBKR Cash Includes Borrowing (September 2026)

One USD settlement balance had hidden borrowing in another currency. IBKR now has
a dedicated cash/debt panel: native balances feed one signed net USD account value.
Other brokers keep their ordinary cash forms. Positive allocation pies explain the
debt deduction, while net worth includes it directly.

The daily sync reads two complete broker samples, checks them against currency and
account totals, and reconciles existing verified instruments. Native weighted
averages and quantities follow the broker; the original USD ledger and histories
remain. Source snapshots and private before/after checkpoints record reconciliation
without inventing executions. Full closures require sale evidence and retain their
history. Unknown assets, partial reads and stale inputs stop the entire update.

A failed first native repair also taught us to test the database transport, not
only the formulas. Prisma can move a freshly calculated average by one floating
point unit. We accept that minute rounding only in new derived fields and keep
old USD records exact. An interrupted multi-row sync rolls back; retries are
idempotent, and restoration checks the exact saved financial state.

Daily runs use the existing owner session and stop on expired authentication.
Read-only agent credentials do not gain writes. The schedule starts only after
deployment and a successful production rehearsal; the [runbook](docs/solutions/2026-09-30-ibkr-cash-sync.md)
defines the source, edit and notification rules.

### Initial IBKR chat handoff (October 2026, superseded below)

The old sync control was a JSON importer: it could safely reconcile a capture but
could not fetch one. A direct retail IBKR gateway would require daily sign-in.
Instead, the owner chose a small **Sync via Codex** handoff that reuses the connected
IBKR plugin. Save the existing local chat link once, click the button, then press
Send in Codex. The existing checkpoint, validation and independent readback flow
still does the actual work. The JSON control is now **Import broker capture**.

The distinction matters: opening another app is not evidence that any position has
changed. The button never claims it queued or completed a sync. Chat links live
only in browser storage, keyed by an owned IBKR anchor, and the generated prompt
contains an anchor reference rather than a portfolio export. URL validation keeps
navigation on local Codex chats and discards supplied prompts/host parameters. We
added no financial write endpoint, credentials or permissions to make this work.

### One-click IBKR sync (October 2026)

The owner found the extra Send step too cumbersome. We verified that the installed
Codex app-server can call the existing IBKR connector directly without an AI turn.
A small Mac helper now handles only those fixed reads and private audit files.
The signed-in browser keeps all FolioBuddy mutation authority: preview, verified
local backup, apply the same state, then independent saved-record verification.
There is no separate broker gateway or daily gateway login.

One-time setup pairs one browser origin, owned cash anchor and connector link.
**Sync IBKR** shows progress and the result in the app's toast while the user
continues to navigate. The toast stays open during sync and dismisses automatically
after showing the result. **Sync Details** shows the capture time and exact changes.
On a phone, the button queues a request for the owner's connected Mac. The device
claims it with its existing signed grant and runs the same backup and verification
steps as the daily sync. Duplicate taps share one request, and an unclaimed request
expires after five minutes. A request before the daily hour leaves the daily run due.
The helper accepts no arbitrary tools or commands, never sees Clerk credentials,
and cannot approve authentication or broker actions. A connection change requires
pairing again. The app fails visibly on uncertain outcomes instead of declaring a
request sent or a database write alone to be success.

The real sandbox rehearsal changed fictional holdings and cash, then verified the
checkpoint and preserved ledger/history. Native amounts keep stored precision;
the result display uses the same clean price/amount formatting and privacy mask as
the rest of the app. A broker capture can include a sold holding with zero shares
and zero market value. Reconciliation and the checkpoint verifier treat it like
an absent holding, requiring complete sale evidence before closing a saved row.
See the [setup and maintenance runbook](docs/solutions/2026-10-01-ibkr-one-click-sync.md).

The first production button test exposed a timing case: IBKR had refreshed its
BASE cash total while a currency row still carried an older exchange rate. The
strict preview saved nothing, but immediately ending the button flow
made the owner repeat the same action. The browser now closes that rejected job
and can request a new pair of reads after ten seconds, with three attempts maximum.
Only the two cash/FX preview errors qualify. Native holdings/cash and app financial
records must remain unchanged, and every attempt keeps its actual receipts.
Validation budgets, backup verification and the rule against retrying uncertain
writes remain intact. The existing Mac installation needs only a page refresh.

Retrying did not solve a persistently older currency FX quote. The owner clarified
that sync should copy the latest broker values, and normal FX differences should
not block it. The cash cross-check now allows a bounded 1% of gross foreign cash
exposure plus rounding, while the saved cash remains the exact latest BASE total.
Native balances and quoted rates are preserved, including debt. Gross exposure
matters because cash and borrowing can offset to almost zero; base-currency cash
gets no FX allowance. Missing/changed identities, native amounts, securities and
large unexplained discrepancies still fail validation. Unit, database and browser
checks cover a broker total that differs from both the row conversions and the
separately refreshed summary. No helper reinstall or schema change is needed.

### Daily IBKR sync on Merlin (October 2026)

The browser heartbeat could stall on a native Save dialog while the Mac was locked,
and Codex's local automation could not be moved to the always-on Mac mini through
the supported scheduling tool. The owner approved a small browser-free worker with
its own revocable permission to reconcile only the owned IBKR account.

Merlin generates a private signing key locally; the owner enrolls only its public
details in the IBKR cash panel. Signed requests bind the device, destination, exact
operation/body, time and a single-use nonce. Authorization is rechecked inside the
financial transaction, so revoking the device cannot race a previously checked
request into a later write. The general agent API stays read-only.

The worker reuses the fixed broker reads and financial audit checks. It saves and
reads back a private checkpoint before applying, then independently verifies saved
records before reporting success. An uncertain write blocks later automatic runs;
it never quietly retries or rewrites history. The Singapore schedule runs once per
date after 06:00 and catches up when the logged-in Mac becomes available. The app
shows last contact, last verified capture, native changes and overdue/error states.
The browser button remains a separate on-demand path.

The end-to-end rehearsal caught a subtle transport issue: PostgreSQL JSONB through
Prisma can round the final bit of a floating-point value. Rehashing that decoded
checkpoint rejected an otherwise exact preview. Attempts now also retain canonical
text for source and checkpoint evidence, without loosening financial checks.
Independent review caught separate definitions of "unchanged" during first-time
broker linking, and a status panel that could miss its deadline when identical
poll responses did not trigger React renders. Completion now compares native
financial changes, and the panel observes poll timestamps. Device revocation stays
available after an account-shape change; installer updates respect the run lock;
public enrollment signs a locally pinned cash reference before the first read.
Settings also lists active IBKR permissions so moving a cash position cannot hide
the owner's disconnect control.

Tests and a deployed feature are not proof that the schedule moved. The old local
heartbeat stays active until the owner connection and a fresh production worker run
are verified. Installation, expiry, revocation and manual recovery are in the
[Merlin runbook](docs/solutions/2026-10-02-ibkr-merlin-background-sync.md).

### IBKR connections belong to each signed-in user (October 2026)

The owner asked us to check whether another Gmail login could accidentally inherit
his Mac or IBKR access. The daily signed worker already enforced owner, cash anchor,
key and attempt identity. A two-owner PostgreSQL rehearsal verified both positive
flows and rejected copied enrollments, foreign signatures, attempt substitutions,
listing and revocation across owners without changing either portfolio.

The check exposed two separate holes in the older browser path: a shared query cache
could survive a login change, and a saved helper token did not itself prove the
current FolioBuddy owner. Login sessions now receive separate caches and abortable
API contexts. Direct sync captures its starting login and token, checks every async
boundary, and suppresses late results after a switch, even A → B → A.

Clearing a cache alone is insufficient: queued mutations can outlive it, and
Clerk's token getter can start returning the next login before React commits that
change. Requests now check the token's user and session claims before dispatch;
mutations guard actual execution, retries and observer option updates. Trade-save
recovery also stops before a follow-up read when its starting session changes.

The helper now requires a fresh, one-use owner permit for every action. Its own
challenge pins the anchor, connector, operation and job; the backend derives owner
from Clerk and consumes the permit atomically. A saved local token plus another
user's permit fails before broker reads. The helper verifies checkpoint ownership
against this same grant and keeps a durable pending guard after a possible apply.
An interrupted or uncertain result cannot silently start another sync.

First-approved connector ownership is retained across device revocation and cash
entry deletion. This guards accidental reuse of a known connection; it does not
attest who owns the external brokerage account. Different people need separate
macOS profiles and their own Codex/IBKR sign-ins. Setup is now “Connect a Mac”, with
a user-chosen name; Merlin is just one user's device. Protocol 2 requires a one-time
helper update and browser reconnection, while broker permissions stay read-only.

### The eye also hides quantities (October 2026)

Hiding a cash value while displaying its quantity still exposes the balance.
The eye now masks read-only cash, asset and trade quantities through the same
reactive formatter as account amounts, including details, history, mobile rows,
import previews and broker sync summaries. Snapshot holdings and position previews
also mask their values so they cannot reveal the quantity indirectly.

Current asset prices and published NAVs stay visible, including native-currency
quotes. Average costs and execution prices still belong to the private account
record and remain masked. Editable inputs and clipboard/export data keep their
original values. The lesson is to separate public quotes from account data,
and to check the secondary views when changing the privacy contract.

### Short names need room to be read (October 2026)

Shortening a company name did not help when the table still squeezed it into a
fixed-width column. Portfolio rows now size their columns to the content, and
the shared asset label keeps the complete ticker and a concise company or fund
name visible. Longer names wrap instead of disappearing behind an ellipsis.
Dashboard performers, trade rows, snapshot holdings and news use the same names;
details and exports still retain the original names and share-class information.

The fund NAV display also used a plain space where other currency formatters
used a nonbreaking one. That let `SGD` sit above its amount in a narrow cell.
Native quotes now share the currency formatter, keep the fund's four decimal
places, and stay together in tables, details, imports and broker previews.

## October 2026: Interactions need the same care as the numbers

The app-wide Sparkleup pass kept the existing visual style. Most friction came
from shared controls: hidden mobile navigation still accepted focus, asset search
could close its whole dialog on Escape, and controlled dialogs lost the opener.
The navigation now uses Radix focus management. Dialogs restore focus and let
search close first. Failed first loads now offer a retry without claiming that
the portfolio is empty.

Phone users get investor cards with visible actions. A full allocation now
explains why another investor cannot be added. Dashboard charts measure their
container instead of assuming that a wide viewport guarantees enough room.
This also keeps enlarged text usable beside the desktop sidebar. Explicit
single-column grids fixed the public landing page's mobile overflow.

The check covered all routes, forms, keyboard navigation, saved sample-data
actions, error recovery, and three browser engines. Automated checks help, but
they do not replace physical phone, Windows, or screen-reader testing. The
[coverage record](docs/solutions/runtime-errors/2026-10-20-app-interactions.md)
records the tested paths and remaining limits.

## October 2026: Test the deployment's installation path

The private database repair exposed a backend build failure before app startup.
The existing instance stayed online. npm 10.8.2 crashed while resolving the
standalone Docker dependencies, although the root workspace checks passed.
The Docker context does not include the root lockfile, so those checks covered
a different installation path.

Both Docker stages now pin npm 11.19.1. The root workspace keeps npm 10.8.2.
CI also builds the standalone image, including Prisma generation and TypeScript
compilation. The lesson is to test the actual deployment context before relying
on a green workspace build during infrastructure changes.

# Trade names and a saved default order (25 October 2026)

Some imported trades had the ticker saved as the asset name. The shared label
hid identical names, so those rows lost their subtext. We verified the five
incomplete names against primary sources and corrected the catalog metadata.
The repair kept provider identities and trade fields unchanged. Trade rows now
show the name line consistently, including names that match their ticker.

The journal previously followed entry date, newest first. We added a browser
preference for entry date, exit date, or date logged, in either direction.
Settings and the Review and Ticker tables share this preference. Header clicks
remain temporary. Clearing them restores the saved order. Missing dates stay
last. Date logged uses the creation timestamp and survives later edits.

The lesson: a ticker is not a complete asset name. Verify imported metadata
before treating a missing subtitle as a styling defect. Also distinguish the
event date from the date a journal entry was recorded.

See [the repair and sorting contract](docs/solutions/2026-10-25-trade-labels-default-sort.md).

Edward also authorized routine publication for requested FolioBuddy implementation
work. The project instructions now cover commit, push, PR, merge after checks,
and deployment verification without another publication confirmation. Explicit
release holds still apply. Detailed UI contracts moved into a linked document
to keep both project instruction files below their size limit.

## Tunnel client addresses (25 October 2026)

A tunnel adds a proxy before Traefik. Trusting a fixed number of hops can either hide visitors behind one rate-limit bucket or trust forged addresses on shorter routes. `TRUSTED_PROXY_CIDRS` now lets the deployment name its actual private proxy networks. Express stops at the first untrusted address. Live forwarding and forged-header checks remain part of DNS cutover.

## CI action defaults can override intent (25 October 2026)

The first private CI run stopped before deployment because the official action already adds `--accept-routes`. Our duplicate flag made Tailscale reject startup. The workflows now disable route acceptance with `tailscale set` immediately after enrollment, then check all three network preferences before production access. The restricted tailnet policy applies throughout enrollment. Review the pinned action's generated command, not only its documented inputs.

## Health checks describe failures, not the network (31 October 2026)

`GET /api/v1/health/db` needs no sign-in, yet a failed check returned Prisma's raw error. Connection errors name the private database host and port, and the uptime workflow prints the response body into a public Actions log. The 503 now says only `Database unavailable`, and the backend logs the cause. No caller read the old text: the dashboard only sees a failed request, and uptime checks the status code. A public route can report that something failed without saying where it runs.

## Search results are unknown until the search answers (1 November 2026)

Three search boxes said "No matching assets" or "No matching benchmarks" when the request had failed: the Add Position and Log New Trade asset pickers, and the Dashboard benchmark search. They also flashed that line during the 150–200 ms debounce, before any request started. The search hooks reported "not loading, no data" in both cases, and every box read that as no match. A query of only spaces searched too, then claimed no match.

The hooks now trim the input and describe the search for the text on screen. `isSearching` covers the debounce wait, the request and its retry, and a request paused offline. `isError` means the results are unknown. A failure shows `SearchErrorNotice` ("Couldn't search assets" with Try again) beside any catalog or preset matches that did load. The empty line appears only after a successful empty response. The pickers now close only when focus leaves the whole picker, so Tab reaches Try again, and Enter no longer acts on options hidden behind "Searching…".

The lesson: the debounce is part of the request. "Not fetched yet" and "fetched nothing" are different answers.

## Rename means rename (1 November 2026)

A words review caught the saved-location rename in Add and Edit Position doing more than renaming. Names compare without case, so changing "kraken" to "Kraken" matched the option against itself and was treated as a merge: the saved name vanished and the field kept "kraken" with no pencil. Renaming to a name already in the list merged silently too. A capitals-only change now renames in place, and any other name already in the list is refused with a message under the box. Rename only ever changes a saved name.

Escape in the rename box also closed the whole dialog, taking the half-filled form with it. Radix listens for Escape on the document during the capture phase, before the box's own key handler runs. The dialog now leaves Escape to a focused box marked `data-cancel-on-escape`, the same way it already waited for an open asset search. The add box and the custody "Add new person" box had the same bug.

Checking in Chromium turned up a third problem: a box opened from a list never kept focus. In the location dropdowns, Radix hands focus back to the trigger in a zero-delay timer scheduled after the component's own, so the trigger won, typing went to its typeahead, and Escape closed the dialog. The box now takes focus in `onCloseAutoFocus`. The custody box replaces its person list outright, so focus fell back to the dialog itself; now whichever control replaces the focused one takes focus. The lessons: a field's key handler can't outrank a layer listening on the document, and two zero-delay timers run in the order they were scheduled.

### IBKR rolling trade-history rejection (6 November 2026)

The broker connector advertised rolling trade periods but returned INVALID_ARGUMENT for them. Month-to-date worked. Sync now retains the rejected receipt and uses that narrower range only for this exact error. The capture records its coverage boundary. Both server reconciliation and the helper checkpoint check block closing a missing holding when the prior sync falls outside that range. Failed reads never become empty execution lists.

## An accessibility sweep, one screen reader at a time (26 November 2026)

A full WCAG 2.2 review found that most problems were not missing features but labels doing too much. The mobile position rows were buttons with `aria-label="View BTC position"`. An `aria-label` replaces everything inside the element, so a screen reader heard the symbol and nothing else: no value, no P&L. The fix removes the label and adds a hidden "View " prefix, so the name now comes from what is on screen. The same mistake hid "Unit Trust" and "Unrealised P&L" in `aria-label`s on plain `<span>`s, which screen readers ignore.

Forms kept submit disabled until every field was valid. A disabled button cannot say why, and in Log Trade the field messages never ran at all. Submit now stays enabled. On a bad submit each failing field gets `aria-invalid` and a linked message, and focus moves to the first one. The messages keep `role="alert"`: pressing Enter in an invalid field submits without moving focus, so focus alone would announce nothing.

Error toasts vanished after four seconds, often with the only explanation of a failure. `@/lib/toast` wraps Sonner so errors stay until dismissed. The landing hero loops for about ten seconds, so it now has a Pause button. WCAG 2.2.2 asks for one once motion runs past five seconds. Trade Analytics sections could only be reordered by dragging, so each section has move up and down buttons too (2.5.7).

The lesson: an accessible name is a replacement, not an addition. Check what an `aria-label` hides before adding one.

## Parallel steps share one machine (2 December 2026)

CI took a median of 300 seconds over five green runs, with every step in one serial job. Two changes went in together (#132). The backend Docker build, about 93 seconds and needing no npm install, moved to its own runner. The seven checks after install moved into one GitHub Actions `parallel` step group. The first run took 228 seconds, 24% faster.

The measurement showed where the time went. Almost all of the gain came from the Docker build leaving the critical path. The parallel group saved only about 23 seconds over the same checks run one after another, because every check in it slowed three to five times: tests 93 → 137 seconds, frontend build 17 → 71 seconds, format check 10 → 52 seconds. Parallel steps run on the same four-core runner, and Vitest already uses every core. A parallel step group helps when its steps wait on the network or a database. It barely helps CPU-bound steps that already use every core. Moving independent work to its own runner adds real CPU, so measure each step before deciding which to use.

## A broker token the server can hold but never show (2 December 2026)

Phase 2 step 2 of the read-only broker plan stores each user's IBKR Flex token on the server (`BrokerCredential`). Think of it as a safe-deposit box: the bank keeps the box, but the key (`BROKER_TOKEN_KEY`) lives somewhere else, and each box only opens in its own slot. AES-256-GCM does the locking. The user id and connector go in as associated data, so a ciphertext copied into another user's row will not open. A database backup holds only locked boxes.

Four things were less obvious than the encryption:

- **Error paths leak more than happy paths.** Express's JSON parser quotes the request body in its error message, and the shared error handler logs that message and sends unexpected errors to Sentry. A malformed save request could have written a token to the logs before any of our code ran. The broker router now answers every error itself with fixed text, and a path-scoped error handler catches parser errors first. The IBKR helper routes had learned the same lesson. A test plants the token in a malformed body and checks every log call.
- **The IV doubles as a version stamp.** A test fetch can take about 75 seconds. If the user saves a new token or disconnects meanwhile, the old fetch must not write its result over the new row. Every save draws a fresh random IV, so the job writes `WHERE iv = <the IV it used>`. A changed row simply matches nothing.
- **A missing key turns a feature off, not the server.** Zod checks the key at boot. A short, hex or placeholder key logs a warning, the status route says `available: false`, and nothing touches the table. The sandbox blanks the key on purpose, so it can never read real credentials.
- **Sentry keeps request bodies unless told not to.** The Node SDK copies each incoming request body onto error events. It is like a security camera that also photocopies every letter handed to the front desk. A security review caught it before merge: a save that failed after reading its body would have sent the token to Sentry. The broker paths now opt out in `lib/sentry.ts`. A test runs the real SDK, and it fails with the token in the event when the opt-out is removed. Lesson: check what your error reporter collects by default, not only what your code sends it.

## A security audit of the usual suspects (14 December 2026)

We ran a 14-point audit (access control, IDOR, secrets, payments, uploads, XSS, SQL injection). Ownership checks, raw SQL, secrets and the IBKR/broker flows all held up. Three things did not, and each one is a "the validator said yes" story:

- **`z.string().url()` is not a link check.** It accepts `javascript:alert(1)`. The unit-trust `factsheetUrl` lives on a shared catalog row and renders as a link for every holder, so one user could plant a script link for another. Links that the app renders must be checked for `http:`/`https:`.
- **`z.number()` accepts Infinity.** JSON has no Infinity, but `1e999` parses to it. Money and quantity fields now use `.finite()`.
- **An id that goes into a URL is part of the URL.** CoinGecko ids went into `?ids=a,b,c` raw. One catalog row with `#` in its id cut off the rest of the query and failed the price batch for every coin in it. The provider now checks and encodes ids.

Lesson: a schema that parses is not a schema that is safe for where the value goes next (a link, a float column, a URL). Tests: `inputHardening.test.ts`, `CoinGeckoProvider.test.ts`.

Two follow-ups from the same session:

- **Two price routes answered strangers.** `POST /prices/refresh` and `GET /prices/historical/:id` had no sign-in check. Nobody's data leaked, but anyone could make the server rewrite every position value or spend our CoinGecko quota. They now need a sign-in. The test was simple: call the route signed out and expect 401, then click the real button signed in and expect 200. A route that only reads stored public data (`/prices/current`, `/fx/rates`) can stay open. A route that calls a provider or writes data cannot.
- **A real scanner beats hand-written patterns.** The first history scan used about 15 regexes. We then installed gitleaks (`brew install gitleaks`) and ran `gitleaks git --log-opts="--all" --redact .`. It found nothing, which is the result we wanted with more confidence behind it.

Runbook: `docs/solutions/2026-12-14-security-audit-input-validation.md`.

## Logging in to a broker without ever holding the password (14 December 2026)

Phase 3 step 2 connects Tiger with an OAuth2 device login. Think of a hotel TV that shows a short code: you type the code on your phone, where you are already signed in, and the TV gets access. FolioBuddy is the TV. The owner approves on Tiger's own site, so FolioBuddy never sees the Tiger password. The server then holds a refresh token, sealed in the same `BrokerCredential` table as the IBKR Flex token.

What was less obvious than the flow itself:

- **Two codes, and only one may travel.** Tiger answers with a long device code and a short user code. The device code is what the server trades for tokens, so it stays in server memory. Settings gets only the short code and Tiger's link.
- **A refresh token changes when you use it.** Tiger may answer each refresh with a new refresh token, and the old one stops working. So the store saves the new token before it does anything else with the access. It writes `WHERE iv = <the IV it read>`, the same version-stamp trick as the Flex check, so a reconnect or disconnect in the middle wins. Two refreshes at once would make one fail, so Tiger checks run one at a time per user.
- **A token nobody holds is still live.** A cancelled login can still receive tokens, and a save can fail after Tiger said yes. Each of those paths revokes the token at Tiger. Otherwise a working key would exist that no row and no screen shows.
- **An unverified claim may only say no.** The access token is a JWT, and FolioBuddy cannot verify its signature. Reading it is still useful, as long as the answer can only refuse or narrow: a token that names a write scope is refused, and the token's account list can shrink the list Tiger's gateway gave, never grow it.
- **The date on the screen is advice.** Tiger's documents say a refresh token lasts 15 days. Settings shows a reconnect-by date from that number. The real signal is a refresh that fails, which the check reports as its own result.
- **A slow login needs a slow poll.** A device login can wait 10 minutes. A 3-second status poll would spend most of the API rate limit (200 requests in 15 minutes) on one screen. The poll runs every 5 seconds, pauses in a hidden tab, and reads once when the owner returns from Tiger's tab.

Not proven yet: any real call to Tiger's login endpoints. The tests use made-up replies shaped by Tiger's documents and the Phase 0 spike. The first real connection checks them.

**The first real login failed, and that was useful (14 December 2026, v1.75.2).** The owner selected one account on Tiger's approval page. Tiger's account list still held more than one live account, and FolioBuddy refused the login. The design had assumed that the list would hold only the selected account. No test could catch this, because every test used replies we wrote ourselves. Lesson: a rule built on an assumption about another company's reply should fail soft. Refusing the login left the owner with no way forward, so Settings now asks which account to read. The tokens wait in server memory for at most 10 minutes during that choice. One flag (`taken`) says who owns them: the choice, a cancel or the deadline. Whoever sets the flag first either saves the tokens or revokes them, so they are never saved twice and never left alive by accident.

**The first real read failed too (14 December 2026, v1.75.3).** Tiger's documentation lists futures options (`FOP`) as an asset type for the positions read. The real gateway refuses it with code 1010, and one refused read failed the whole check. The server logged nothing about Tiger's replies, by design, so the cause was invisible. A one-off local probe printed only the shape of each reply (field names, types and Tiger's codes, never a value) and showed the refused call at once. Two lessons. Documentation for another company's API is a claim to test, not a fact. And a rule that keeps secrets out of logs should still let through the facts that are not secret: the server now logs which read Tiger refused, by method name and code.

## One sync pipeline, two brokers (15 December 2026)

Phase 3 step 3 of the broker plan lets a Tiger read go through the same preview, review, apply, checkpoint, verify and restore pipeline that IBKR uses. The pipeline now takes a storage location, and a "Sync Tiger" button sits on the Tiger group in Portfolio. The decisions live in the Phase 3 step 3 section of `docs/plans/2026-12-01-read-only-broker-connectors.md`.

The first lesson came from a test that guards money. The IBKR tests hash every database write of a known sync into a "golden digest". Adding `storageLocation: 'IBKR'` to the run record changed that digest, although the behavior was the same. The fix was to leave the field out for IBKR and let the column default fill it. A golden digest is strict on purpose: when it changes, first try to make the new code write exactly what the old code wrote.

The second lesson is about what "the thing you reviewed" means. The apply step must write what the owner saw. A second Tiger read at apply time can never be proven equal to the first, because the read times are part of the hash. So the server keeps the previewed snapshot in memory for 10 minutes and the browser sends back only a 64-character state. The browser cannot change the data, because it never holds the data.

The third lesson: a guard must name what stays the same, not what you hope changes. A Tiger reconnect keeps the credential row and its creation time, so "the row is the same" did not prove "the account is the same". The write now locks the row and compares the account too, a new login drops any held preview, and a sync answers 409 while a login is open.

One Postgres detail to remember: a unique index treats NULL values as different from each other. Rows with no storage location are outside the new `(userId, storageLocation, ibkrContractId)` index. That is safe here only because a sync links rows at a named location.
