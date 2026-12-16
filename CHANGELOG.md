# Changelog

## v1.77.1

- Remove "Flex vs Codex Check" from Settings. It said that FolioBuddy compares IBKR reports each day, but the daily sync replaced that check in v1.77.0.

## v1.77.0

- FolioBuddy now syncs your connected IBKR and Tiger accounts by itself, once a day. Connect each broker once in Settings. The Sync IBKR and Sync Tiger buttons are gone.
- A daily sync saves routine changes only: shares that your own trades explain, average costs and cash on holdings that an earlier sync linked. Anything else saves nothing and waits for your review. A notice on that broker group in Portfolio opens the review, where you save or dismiss the changes.
- A daily sync never overwrites your own edits or a sync you undid. It also waits for your review when you hold shares for someone else at that broker, when an average cost moves more than 10% without a trade, and for the first sync at each broker.
- Each IBKR and Tiger group shows when the daily sync last ran and what it did. Tiger also shows the date to reconnect by.
- Choose the sync time in Settings under Broker Sync. The default is 9:00pm in Singapore, after IBKR builds the report for the last US trading day.
- Sync History, with undo, moved to Settings under each broker connection.
- The Mac sync for IBKR stays as a backup, named IBKR Mac Sync in Settings.

## v1.76.0

- Sync your Tiger holdings from the Tiger group in Portfolio. "Sync Tiger" reads your shares, average costs and cash through the read-only connection, and shows each change for review. Nothing is saved until you confirm. FolioBuddy then checks the saved records and reports "Saved and verified".
- The first Tiger sync links each Tiger holding to Tiger's own record, changes its average cost to the average Tiger reports, and adds a "Tiger Cash & Debt" record. Sync History can undo a sync.
- Connecting and syncing Tiger is limited to the FolioBuddy owner for now.

## v1.75.3

- Fix the Tiger connection check. It failed for every account, because Tiger refuses one asset type that FolioBuddy asked about (futures options).

## v1.75.2

- Fix the Tiger connection for a Tiger login that has more than one live account. Settings now asks which account FolioBuddy should read. Before, the login failed and asked you to start again.

## v1.75.1

- Security: a fund's factsheet link must be a web link. Before, a signed-in user could save a script link on a shared fund.
- Security: refreshing prices and loading benchmark price history now need a sign-in.
- Security: a malformed coin id can no longer stop price updates for other coins.
- Reject numbers too large to store in trades, positions, investors and snapshots.
- Statement import refuses a file that is not a PDF.

## v1.75.0

- Connect a Tiger Brokers account in Settings with read-only access. You approve the access on Tiger's site, so FolioBuddy never sees your Tiger password. FolioBuddy checks that it can read the account and shows the date to reconnect by. It does not change your portfolio from Tiger yet.
- The Tiger connection stays off until the server has a Tiger client id.

## v1.74.0

- Use IBKR's statement cost for each IBKR holding. The statement subtracts capital that a company paid back to its shareholders, which IBKR's live average price leaves in. A holding traded since the last statement keeps the live average until the next statement covers the trade. A statement cost within 0.1% of the live average is rounding, so the holding keeps the live average.
- Note each change to an IBKR holding's average cost. Position details list the notes under Cost Changes, with the source of each cost.
- To use statement costs, update the Mac that runs the daily IBKR sync. Until then, it keeps the live average.

## v1.73.0

- Compare each day's IBKR Flex report with the closest sync from your Mac, in Settings under IBKR Flex Connection. Each report shows whether the two reads match, differ only by trades made between them, or differ in ways to review. Nothing changes in your portfolio.

## v1.72.0

- Connect a read-only IBKR Flex token in Settings. FolioBuddy checks that the token can read your IBKR account, links that account and shows when the token expires. It does not change your portfolio from IBKR Flex yet.

## v1.71.1

- Keep Portfolio Value chart labels off the chart line. A label that would cross the line moves beside its marker or to the other side.

## v1.71.0

- Label Portfolio Value chart markers directly on the chart instead of in a legend below it. The `?` beside the title explains each marker, and the hover tooltip stays short.

## v1.70.2

- Show whole dollars and up to one decimal for percentages and ratios in Trade Analytics.

## v1.70.1

- Clear saved trade notes and preserve opening and closing times when their dates stay the same.

## v1.70.0

- Sync Portfolio group order across devices signed into the same account. Import browser orders for sections that have no account order yet.

## v1.69.0

- Reorder Portfolio subgroups by dragging them or using the move buttons. FolioBuddy remembers the order in the current browser.
- Restore the full scroll position when returning to a taller page with Back in iOS Safari.

## v1.68.2

- Keep Portfolio scrolling when a swipe starts on a menu button. Let menus scroll on short screens.
- Keep the current page visible while the next page loads. Restore scroll position on Back.
- Keep the Portfolio summary steady during loading and render only the active holdings layout.

## v1.68.1

- Swipe up to dismiss an IBKR sync toast on mobile, or close it on desktop. The sync keeps running and shows a temporary result.
- Ease the mobile navigation drawer in from the side and give bottom sheets their own vertical motion.

## v1.68.0

- Start an IBKR sync from your phone through a connected Mac and follow the verified result in a toast.

## v1.67.3

- Keep the IBKR toast visible during sync and automatically dismiss it after showing the result.

## v1.67.2

- Show IBKR sync progress and its result in a persistent toast so you can keep using FolioBuddy.
- Sync successfully when IBKR includes closed positions with zero shares and the sales can be verified.

## v1.67.1

- Show the release version, frontend build ID and changelog link in Settings → About.
- Track the release version in the root package manifest and tag the deployed commit.

## Historical releases

The [production deployment history](docs/DEPLOYMENT-HISTORY.md) records the reconstructed versions from v1.0.0 to v1.67.0.

| Version | Change                                                |
| ------- | ----------------------------------------------------- |
| v1.67.0 | Open a full position reduction from the row action    |
| v1.66.0 | Add an interactive net worth demo to the landing page |
| v1.65.0 | Save editable position reduction presets per account  |
| v1.59.0 | Add daily IBKR sync on a Mac                          |
| v1.47.0 | Add the portfolio News tab                            |
| v1.15.0 | Add equities to Portfolio                             |
| v1.0.0  | First recorded production deployment                  |
