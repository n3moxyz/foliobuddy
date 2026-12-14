import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { FlexRateLimiter } from './ibkrFlex.js';
import type { BrokerConnector, BrokerSnapshot } from './snapshot.js';
import { TigerOAuthError, tigerSnapshot } from './tigerSnapshot.js';

export { TigerOAuthError, type TigerOAuthFailure } from './tigerSnapshot.js';

/**
 * Tiger OAuth2 connector: gateway reads (accounts, positions, prime_assets, filled_orders)
 * → BrokerSnapshot. Phase 0 findings: docs/plans/2026-12-01-read-only-broker-connectors.md.
 *
 * The access token is a 1-hour OAuth2 token with read scopes only. Tiger enforces the scopes,
 * and this connector also refuses a token that claims any scope that is not a read scope.
 * The token travels only in the Authorization header. No error, log line or Sentry event may
 * carry it, so every error here is fixed text with no `cause`.
 */
export const TIGER_GATEWAY_URL = 'https://openapi.tigerfintech.com/gateway';
const GATEWAY_VERSION = '2.0';
const USER_AGENT = 'FolioBuddy/1.0';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_TOKEN_LENGTH = 8192;
/** Refuse a token this close to expiry: one sync makes several calls. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** Tiger's `filled_orders` covers at most 90 days per request. */
export const TIGER_ORDER_HISTORY_MS = 90 * DAY_MS;
/** 20 pages of Tiger's default 100 orders fill the snapshot's 2,000-execution limit. */
export const TIGER_MAX_ORDER_PAGES = 20;
/**
 * Every non-stock `sec_type` Tiger's positions read takes, except `CASH` (currency balances,
 * which `prime_assets` covers). Each is read on its own and must hold nothing.
 *
 * `FOP` (futures options) is not here. Tiger's docs list it, but the real gateway refuses it
 * with code 1010, which failed every read. Futures options sit in the futures segment, and
 * the snapshot refuses an account whose futures segment holds any value or cash.
 */
export const TIGER_NON_STOCK_SEC_TYPES = ['OPT', 'WAR', 'IOPT', 'FUT', 'FUND', 'CC'];
/** Tiger's advice for rate-limit replies: wait 1 s, 2 s, then 4 s. */
export const TIGER_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
/** The gateway reads `timestamp` as China/Singapore time (UTC+8, no daylight saving). */
const GATEWAY_UTC_OFFSET_MS = 8 * 3_600_000;

/**
 * A read scope looks like `api.account:read`. Requiring this shape for every granted scope
 * refuses the trade-write scope and any other scope Tiger adds later.
 */
export const TIGER_READ_SCOPE = /^api\.[a-z]+:read$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Tiger order ids exceed 2^53. Quote them before JSON.parse so no digit is rounded. */
const NUMERIC_ID = /"id"\s*:\s*(\d+)(?=\s*[,}\]])/g;

export const TIGER_FETCH_MESSAGES = {
  tokenExpired: 'The Tiger connection has expired. Reconnect Tiger in Settings.',
  tokenInvalid: 'Tiger does not accept this connection. Reconnect Tiger in Settings.',
  notReadOnly:
    'FolioBuddy could not confirm that this Tiger connection is read-only, so it was not used. Reconnect Tiger and approve read access only.',
  forbidden: 'Tiger refused access for this connection. Check the account in Tiger.',
  accountMissing: 'This Tiger connection does not include the saved account. Reconnect Tiger.',
  accountType: 'FolioBuddy syncs live Tiger universal accounts only.',
  rateLimited: 'Tiger is limiting requests for this account. Try again in a few minutes.',
  unavailable: 'Tiger could not answer right now. Try again later.',
  unreachable: 'FolioBuddy could not reach Tiger. Try again later.',
  rejected: 'Tiger rejected the request or sent a reply FolioBuddy cannot read.',
  tooLarge: 'The Tiger reply is too large.',
  tooManyOrders: 'Tiger reports more filled orders than FolioBuddy can read in one sync.',
} as const;

const M = TIGER_FETCH_MESSAGES;

const credentialSchema = z.object({
  accessToken: z.string().max(MAX_TOKEN_LENGTH).regex(JWT),
  /** The Tiger account to read, chosen when the owner connects. */
  account: z.string().regex(/^[A-Za-z0-9]{4,32}$/),
});
export type TigerOAuthCredential = z.infer<typeof credentialSchema>;

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Tiger counts requests per account and method over 60 s: 60 a minute for the account
 * reads, 120 for filled orders. The Flex limiter is stricter (one per 1.1 s, 10 per 61 s
 * for each key), so one instance keyed by account and method keeps every call inside it.
 * One sync makes 9 positions reads, which fit in one window.
 */
const sharedLimiter = new FlexRateLimiter();

export interface TigerOAuthDeps {
  fetch: typeof fetch;
  clock: Clock;
  limiter: FlexRateLimiter;
}

type GatewayMethod = 'accounts' | 'positions' | 'prime_assets' | 'filled_orders';
type Biz = Record<string, string | number>;
type GatewayCall = (method: GatewayMethod, biz: Biz) => Promise<unknown>;

const failure = {
  tokenExpired: () => new TigerOAuthError('token-expired', M.tokenExpired, 409),
  tokenInvalid: () => new TigerOAuthError('token-invalid', M.tokenInvalid, 409),
  notReadOnly: () => new TigerOAuthError('not-read-only', M.notReadOnly, 409),
  forbidden: () => new TigerOAuthError('forbidden', M.forbidden, 409),
  rateLimited: () => new TigerOAuthError('rate-limited', M.rateLimited, 429),
  unavailable: () => new TigerOAuthError('unavailable', M.unavailable, 503),
  unreachable: () => new TigerOAuthError('unavailable', M.unreachable, 503),
  rejected: () => new TigerOAuthError('rejected', M.rejected, 502),
  tooLarge: () => new TigerOAuthError('unsupported', M.tooLarge, 422),
};

// ---- Token checks (no network) ---------------------------------------------------------

/** Reads the JWT payload WITHOUT verifying it. Only ever used to refuse a token. */
function unverifiedClaims(token: string): Record<string, unknown> | undefined {
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
    );
    return payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Defensive only: Tiger enforces the scopes it granted. A token whose `scope` claim is missing
 * or names anything other than read scopes is refused before any request. The device login
 * runs the same check on every token Tiger issues, before anything is saved.
 */
export function checkTigerToken(token: string, now: number): void {
  const claims = unverifiedClaims(token);
  if (!claims) throw failure.tokenInvalid();
  const raw = claims.scope;
  const scopes = typeof raw === 'string' ? raw.split(/\s+/).filter(Boolean) : raw;
  if (
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    !scopes.every((scope) => typeof scope === 'string' && TIGER_READ_SCOPE.test(scope))
  )
    throw failure.notReadOnly();
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw failure.tokenInvalid();
  if (claims.exp * 1000 <= now + TOKEN_EXPIRY_MARGIN_MS) throw failure.tokenExpired();
}

// ---- One gateway request ---------------------------------------------------------------

function gatewayTimestamp(now: number): string {
  return new Date(now + GATEWAY_UTC_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

function parseGatewayJson(text: string): unknown {
  return JSON.parse(text.replace(NUMERIC_ID, '"id":"$1"'));
}

/** Reads a reply as UTF-8 text, and stops at `limit` bytes. */
export async function readCapped(response: Response, limit = MAX_RESPONSE_BYTES): Promise<string> {
  if (Number(response.headers.get('content-length')) > limit) throw failure.tooLarge();
  if (!response.body) throw failure.rejected();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      throw failure.unreachable();
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw failure.tooLarge();
    }
    chunks.push(next.value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw failure.rejected();
  }
}

/** A failure worth retrying, with what to throw once retries run out. */
class Transient {
  constructor(
    readonly failure: TigerOAuthError,
    readonly code: number | string
  ) {}
}

/** Returns a failure worth retrying, and throws any other. */
function settle(outcome: TigerOAuthError | Transient): Transient {
  if (outcome instanceof Transient) return outcome;
  throw outcome;
}

const envelopeSchema = z.object({ code: z.number().int(), data: z.unknown() });

/** Maps a non-zero Tiger `code`. Codes 2 and 5 are retried. */
function codeFailure(code: number): TigerOAuthError | Transient {
  switch (code) {
    case 2: // Tiger's own network read timed out
      return new Transient(failure.unavailable(), code);
    case 5: // rate limited
      return new Transient(failure.rateLimited(), code);
    case 4: // access forbidden (IP list, blocked account)
      return failure.forbidden();
    case 2400: // user token missing, invalid or expired
      return failure.tokenInvalid();
    default:
      return failure.rejected();
  }
}

function httpFailure(status: number): TigerOAuthError | Transient {
  if (status === 429) return new Transient(failure.rateLimited(), status);
  if (status === 502 || status === 503 || status === 504)
    return new Transient(failure.unavailable(), status);
  if (status === 401) return failure.tokenInvalid();
  if (status === 403) return failure.forbidden();
  return status >= 500 ? failure.unavailable() : failure.rejected();
}

/** One gateway POST. Returns `data`, a Transient to retry, or throws a final error. */
async function gatewayOnce(
  deps: TigerOAuthDeps,
  token: string,
  limiterKey: string,
  method: GatewayMethod,
  biz: Biz
): Promise<unknown> {
  await deps.limiter.acquire(`${limiterKey}:${method}`);
  const sortedBiz = Object.fromEntries(Object.entries(biz).sort(([a], [b]) => a.localeCompare(b)));
  let response: Response;
  try {
    response = await deps.fetch(TIGER_GATEWAY_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json;charset=UTF-8',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        method,
        version: GATEWAY_VERSION,
        charset: 'UTF-8',
        timestamp: gatewayTimestamp(deps.clock.now()),
        biz_content: JSON.stringify(sortedBiz),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Drop the cause: a fetch error could quote the request, and the request holds the token.
    throw failure.unreachable();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return settle(httpFailure(response.status));
  }
  let envelope: z.infer<typeof envelopeSchema>;
  try {
    envelope = envelopeSchema.parse(parseGatewayJson(await readCapped(response)));
  } catch (error) {
    if (error instanceof TigerOAuthError) throw error;
    throw failure.rejected();
  }
  if (envelope.code !== 0) {
    const outcome = codeFailure(envelope.code);
    // Tiger's code and our own request names only: they say which read Tiger refused.
    if (!(outcome instanceof Transient))
      logger.warn('Tiger gateway refused a request', {
        method,
        secType: typeof biz.sec_type === 'string' ? biz.sec_type : undefined,
        code: envelope.code,
      });
    return settle(outcome);
  }
  if (typeof envelope.data !== 'string') return envelope.data;
  try {
    return parseGatewayJson(envelope.data);
  } catch {
    throw failure.rejected();
  }
}

async function gatewayCall(
  deps: TigerOAuthDeps,
  token: string,
  limiterKey: string,
  method: GatewayMethod,
  biz: Biz
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await gatewayOnce(deps, token, limiterKey, method, biz);
    if (!(result instanceof Transient)) return result;
    if (attempt >= TIGER_RETRY_DELAYS_MS.length) throw result.failure;
    logger.warn('Tiger gateway busy; retrying', {
      method,
      code: result.code,
      attempt: attempt + 1,
    });
    await deps.clock.sleep(TIGER_RETRY_DELAYS_MS[attempt]);
  }
}

// ---- Reads -----------------------------------------------------------------------------

const listSchema = z.union([
  z.array(z.unknown()),
  z.object({ items: z.array(z.unknown()) }).transform((data) => data.items),
]);
const pageSchema = z.object({
  items: z.array(z.unknown()).max(1000),
  nextPageToken: z.string().max(4096).nullish(),
});

function items(data: unknown): unknown[] {
  const parsed = listSchema.safeParse(data);
  if (!parsed.success) throw failure.rejected();
  return parsed.data;
}

const accountItemSchema = z.object({
  account: z.union([z.string(), z.number()]).transform(String),
  accountType: z.string(),
});

/** Tiger's type for a live universal account, the only kind FolioBuddy reads. */
const LIVE_ACCOUNT_TYPE = 'STANDARD';

/** The saved account must be in this token's grant, and a live universal (STANDARD) one. */
async function checkAccount(call: GatewayCall, account: string): Promise<void> {
  const matches = items(await call('accounts', {})).filter(
    (item) => accountItemSchema.safeParse(item).data?.account === account
  );
  if (matches.length === 0) throw new TigerOAuthError('account', M.accountMissing, 409);
  if (matches.length > 1) throw failure.rejected();
  if (accountItemSchema.parse(matches[0]).accountType !== LIVE_ACCOUNT_TYPE)
    throw new TigerOAuthError('account', M.accountType, 422);
}

/**
 * The account ids the token itself names, when its `accounts` claim is a plain list. Read
 * WITHOUT verifying the token, so it may only ever narrow what the gateway reports.
 */
function claimedAccounts(token: string): Set<string> | undefined {
  const claim = unverifiedClaims(token)?.accounts;
  if (!Array.isArray(claim) || claim.length === 0) return undefined;
  if (!claim.every((item) => typeof item === 'string' || typeof item === 'number'))
    return undefined;
  return new Set(claim.map(String));
}

/**
 * The live universal accounts this token may read, for the device login to bind one. One
 * gateway call. When the token names its accounts, only those count: the owner picks them
 * on Tiger's consent screen. An account id the connector could not read later is refused.
 */
export async function listTigerLiveAccounts(
  accessToken: string,
  deps: Partial<TigerOAuthDeps> = {}
): Promise<string[]> {
  if (!credentialSchema.shape.accessToken.safeParse(accessToken).success)
    throw failure.tokenInvalid();
  const resolved: TigerOAuthDeps = {
    fetch: deps.fetch ?? fetch,
    clock: deps.clock ?? systemClock,
    limiter: deps.limiter ?? sharedLimiter,
  };
  checkTigerToken(accessToken, resolved.clock.now());
  // No account is known yet, so the limiter key comes from the token.
  const limiterKey = `tiger-login:${createHash('sha256').update(accessToken).digest('hex')}`;
  const data = await gatewayCall(resolved, accessToken, limiterKey, 'accounts', {});
  const accounts: string[] = [];
  for (const item of items(data)) {
    const parsed = accountItemSchema.safeParse(item);
    if (!parsed.success) throw failure.rejected();
    if (parsed.data.accountType !== LIVE_ACCOUNT_TYPE) continue;
    if (!credentialSchema.shape.account.safeParse(parsed.data.account).success)
      throw failure.rejected();
    accounts.push(parsed.data.account);
  }
  const claimed = claimedAccounts(accessToken);
  return claimed ? accounts.filter((account) => claimed.has(account)) : accounts;
}

async function filledOrders(call: GatewayCall, biz: Biz): Promise<unknown[]> {
  const orders: unknown[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < TIGER_MAX_ORDER_PAGES; page += 1) {
    const data = await call('filled_orders', pageToken ? { ...biz, page_token: pageToken } : biz);
    const parsed = pageSchema.safeParse(Array.isArray(data) ? { items: data } : data);
    if (!parsed.success) throw failure.rejected();
    orders.push(...parsed.data.items);
    const next = parsed.data.nextPageToken;
    if (!next) return orders;
    if (next === pageToken) throw failure.rejected(); // a reply that would loop forever
    pageToken = next;
  }
  throw new TigerOAuthError('unsupported', M.tooManyOrders, 422);
}

/**
 * Reads one Tiger account and maps it to a validated snapshot.
 * Every failure is a {@link TigerOAuthError} with fixed text.
 */
export async function fetchTigerOAuthSnapshot(
  credential: TigerOAuthCredential,
  deps: Partial<TigerOAuthDeps> = {}
): Promise<BrokerSnapshot> {
  const parsed = credentialSchema.safeParse(credential);
  if (!parsed.success) {
    const tokenOk = credentialSchema.shape.accessToken.safeParse(credential?.accessToken).success;
    throw tokenOk ? new TigerOAuthError('account', M.accountMissing, 409) : failure.tokenInvalid();
  }
  const { accessToken, account } = parsed.data;
  const resolved: TigerOAuthDeps = {
    fetch: deps.fetch ?? fetch,
    clock: deps.clock ?? systemClock,
    limiter: deps.limiter ?? sharedLimiter,
  };
  checkTigerToken(accessToken, resolved.clock.now());
  const limiterKey = `tiger:${createHash('sha256').update(account).digest('hex')}`;
  const call: GatewayCall = (method, biz) =>
    gatewayCall(resolved, accessToken, limiterKey, method, biz);

  await checkAccount(call, account);
  const readStartedAt = resolved.clock.now();
  const positionsBiz = { account, sec_type: 'STK' };
  const firstPositions = items(await call('positions', positionsBiz));
  const otherPositions: unknown[] = [];
  for (const secType of TIGER_NON_STOCK_SEC_TYPES)
    otherPositions.push(...items(await call('positions', { account, sec_type: secType })));
  const primeAssets = await call('prime_assets', { account });
  const secondPositions = items(await call('positions', positionsBiz));
  const asOf = resolved.clock.now();
  const executionsFrom = asOf - TIGER_ORDER_HISTORY_MS;
  const orders = await filledOrders(call, {
    account,
    sec_type: 'STK',
    start_date: executionsFrom,
    end_date: asOf,
  });
  return tigerSnapshot({
    account,
    readStartedAt,
    asOf,
    executionsFrom,
    firstPositions,
    otherPositions,
    primeAssets,
    secondPositions,
    filledOrders: orders,
  });
}

export const tigerOAuthConnector: BrokerConnector<TigerOAuthCredential> = {
  source: 'tiger-oauth',
  fetchSnapshot: (credential) => fetchTigerOAuthSnapshot(credential),
};
