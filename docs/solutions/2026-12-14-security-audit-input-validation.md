# Check a value for where it goes next

## Problem

A 14-point security audit (14 December 2026) found five gaps. Ownership checks, raw SQL, secrets and the IBKR and broker flows needed no change.
In each gap, a Zod schema accepted a value that was unsafe at its destination.

- **Links.** `z.string().url()` accepts `javascript:` and `data:` links. `POST /assets/unit-trust` stored `factsheetUrl` on a shared catalog row, and the app rendered it as a link for every holder.
- **Numbers.** `z.number()` accepts Infinity in Zod 3. JSON `1e999` parses to Infinity, so it passed `.positive()` on trades, positions, investors, snapshots and catalog prices.
- **Provider ids in URLs.** CoinGecko ids went into request URLs without encoding. An id that contains `#` removed the rest of the query, so the price batch failed for every coin in it. An id of `..` reached other CoinGecko endpoints with the server's key.
- **Public routes.** `POST /prices/refresh` and `GET /prices/historical/:id` had no sign-in check. Any caller could rewrite all position values or spend the provider quota.
- **Uploads.** The statement route read any bytes as a PDF.

## Fix

- A link that the app renders must pass an `http:` or `https:` check on the server. See `httpUrlSchema` in `routes/assets.ts`. The Yahoo news mapper drops other links.
- Money, price and quantity fields use `z.number().finite()`.
- `CoinGeckoProvider` checks each id with `isCoinGeckoId()` and applies `encodeURIComponent`. A batch skips a bad id instead of failing.
- Both price routes use `ensureUser`. `GET /prices/current`, `GET /prices/history/:assetId` and `GET /fx/rates` stay public: they read stored public data.
- The statement route requires the `%PDF-` marker in the first 1024 bytes, and returns 415 otherwise.

## Rules for new code

- Check a new link field with `httpUrlSchema`, not `z.string().url()` alone.
- Add `.finite()` to each new numeric field.
- Encode each value that enters an outbound URL. Check its format first when one bad value can fail a shared batch.
- Give each new route `ensureUser` unless it only reads stored public data. A route that calls a provider or writes data is never public.

## Verification

- `npm test --workspace=@foliobuddy/backend -- inputHardening prices CoinGeckoProvider YahooFinanceProvider assets`
- Production, signed out: `POST /api/v1/prices/refresh` and `GET /api/v1/prices/historical/bitcoin` return 401.
- Secrets: `gitleaks git --log-opts="--all" --redact .` reported no leaks on 14 December 2026. The global `pre-commit` hook blocks new secrets.
