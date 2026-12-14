import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../lib/logger.js';
import { FLEX_MIN_REQUEST_GAP_MS, FlexRateLimiter } from '../services/brokers/ibkrFlex.js';
import {
  TIGER_FETCH_MESSAGES as M,
  TIGER_GATEWAY_URL,
  TIGER_MAX_ORDER_PAGES,
  TIGER_NON_STOCK_SEC_TYPES,
  TIGER_ORDER_HISTORY_MS,
  TIGER_RETRY_DELAYS_MS,
  TigerOAuthError,
  fetchTigerOAuthSnapshot,
  listTigerLiveAccounts,
  tigerOAuthConnector,
} from '../services/brokers/tigerOAuth.js';
import {
  TIGER_SNAPSHOT_MESSAGES as SNAPSHOT_MESSAGES,
  tigerSnapshot,
} from '../services/brokers/tigerSnapshot.js';
import {
  TIGER_ACCOUNT as ACCOUNT,
  TIGER_FIXTURE_NOW as NOW,
  READ_ONLY_SCOPE,
  accountRows,
  gatewayReply,
  orderRow,
  positionRow,
  primeAssets,
  tigerJwt,
  tigerOrders,
  tigerPositions,
} from './helpers/tiger.js';

// A fictional token. Its payload segment is unique, so a leak of it anywhere is easy to find.
const TOKEN = tigerJwt({ jti: 'leak-canary-7f3a9c' });
const CANARY = TOKEN.split('.')[1];

type Reply = { status?: number; body: string; headers?: Record<string, string> } | Error;
const ok = (data: unknown): Reply => ({ body: gatewayReply(data) });
const code = (value: number, message = 'error'): Reply => ({
  body: gatewayReply(null, value, message),
});

const accounts = ok({ items: accountRows() });
const positions = ok({ items: tigerPositions() });
const assets = ok(primeAssets());
const orders = ok({ items: tigerOrders() });
const noRows = ok({ items: [] });
/** One empty reply for each non-stock class the connector reads. */
const nonStockReads = (): Reply[] => TIGER_NON_STOCK_SEC_TYPES.map(() => noRows);
/** Every reply before the first filled-orders page. */
const beforeOrders = (): Reply[] => [accounts, positions, ...nonStockReads(), assets, positions];
const happy = (): Reply[] => [...beforeOrders(), orders];

interface SentRequest {
  at: number;
  url: string;
  init: RequestInit;
  body: Record<string, string>;
  biz: Record<string, unknown>;
}

function harness(replies: Reply[]) {
  let time = NOW;
  const sleeps: number[] = [];
  const requests: SentRequest[] = [];
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    requests.push({
      at: time,
      url: String(input),
      init: init!,
      body,
      biz: JSON.parse(body.biz_content),
    });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (reply instanceof Error) throw reply;
    return new Response(reply.body, { status: reply.status ?? 200, headers: reply.headers });
  });
  const deps = { fetch, clock, limiter: new FlexRateLimiter(clock) };
  return {
    fetch,
    sleeps,
    requests,
    run: (credential = { accessToken: TOKEN, account: ACCOUNT }) =>
      fetchTigerOAuthSnapshot(credential, deps),
  };
}

async function failure(promise: Promise<unknown>): Promise<TigerOAuthError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TigerOAuthError);
    return error as TigerOAuthError;
  }
  throw new Error('Expected the fetch to fail');
}

beforeEach(() => vi.clearAllMocks());

describe('fetchTigerOAuthSnapshot', () => {
  it('reads the account in order and returns the snapshot', async () => {
    const h = harness(happy());
    const snapshot = await h.run();

    expect(h.requests.map((r) => r.body.method)).toEqual([
      'accounts',
      'positions',
      ...TIGER_NON_STOCK_SEC_TYPES.map(() => 'positions'),
      'prime_assets',
      'positions',
      'filled_orders',
    ]);
    const asOf = Date.parse(snapshot.asOf);
    expect(h.requests.map((r) => r.biz)).toEqual([
      {},
      { account: ACCOUNT, sec_type: 'STK' },
      ...['OPT', 'WAR', 'IOPT', 'FUT', 'FUND', 'CC'].map((secType) => ({
        account: ACCOUNT,
        sec_type: secType,
      })),
      { account: ACCOUNT },
      { account: ACCOUNT, sec_type: 'STK' },
      {
        account: ACCOUNT,
        sec_type: 'STK',
        start_date: asOf - TIGER_ORDER_HISTORY_MS,
        end_date: asOf,
      },
    ]);
    expect(snapshot).toEqual(
      tigerSnapshot({
        account: ACCOUNT,
        readStartedAt: NOW,
        asOf,
        executionsFrom: asOf - TIGER_ORDER_HISTORY_MS,
        firstPositions: tigerPositions(),
        otherPositions: [],
        primeAssets: primeAssets(),
        secondPositions: tigerPositions(),
        filledOrders: tigerOrders(),
      })
    );
    expect(snapshot.readStartedAt).toBe(new Date(NOW).toISOString());
  });

  it('sends the gateway envelope with a bearer token', async () => {
    const h = harness(happy());
    await h.run();
    const [first] = h.requests;
    expect(first.url).toBe(TIGER_GATEWAY_URL);
    expect(first.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(first.init.signal).toBeInstanceOf(AbortSignal);
    expect(first.init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json;charset=UTF-8',
    });
    // 02:00 UTC is 10:00 in Singapore.
    expect(first.body).toEqual({
      method: 'accounts',
      version: '2.0',
      charset: 'UTF-8',
      timestamp: '2026-12-02 10:00:00',
      biz_content: '{}',
    });
  });

  it('keeps every digit of order ids above 2^53', async () => {
    const snapshot = await harness(happy()).run();
    expect(snapshot.executions.map((e) => e.id)).toEqual([
      '31227598058424321',
      '31227598058424325',
    ]);
    expect(Number('31227598058424321')).toBe(Number('31227598058424320')); // why it matters
  });

  it('reads `data` sent as a JSON string', async () => {
    const asString = (data: unknown): Reply => ({
      body: JSON.stringify({
        code: 0,
        data: JSON.stringify(data).replace(/"id":"(\d+)"/g, '"id":$1'),
      }),
    });
    const h = harness([
      asString({ items: accountRows() }),
      positions,
      ...nonStockReads(),
      asString(primeAssets()),
      positions,
      asString({ items: tigerOrders() }),
    ]);
    const snapshot = await h.run();
    expect(snapshot.executions.map((e) => e.id)).toEqual([
      '31227598058424321',
      '31227598058424325',
    ]);
  });

  it('follows the next page token with the same filters', async () => {
    const [firstOrder, secondOrder] = tigerOrders();
    const h = harness([
      ...beforeOrders(),
      ok({ items: [firstOrder], nextPageToken: 'page-2' }),
      ok({ items: [secondOrder], nextPageToken: '' }),
    ]);
    const snapshot = await h.run();
    expect(snapshot.executions).toHaveLength(2);
    const [page1, page2] = h.requests.slice(beforeOrders().length).map((r) => r.biz);
    expect(page2).toEqual({ ...page1, page_token: 'page-2' });
  });

  it('stops paging at the snapshot limit', async () => {
    const pages = Array.from({ length: TIGER_MAX_ORDER_PAGES }, (_, i) =>
      ok({ items: [], nextPageToken: `page-${i + 2}` })
    );
    const h = harness([...beforeOrders(), ...pages]);
    expect(await failure(h.run())).toMatchObject({
      reason: 'unsupported',
      statusCode: 422,
      message: M.tooManyOrders,
    });
    expect(h.fetch).toHaveBeenCalledTimes(beforeOrders().length + TIGER_MAX_ORDER_PAGES);
  });

  it('refuses a page token that repeats', async () => {
    const page = ok({ items: [], nextPageToken: 'same' });
    const h = harness([...beforeOrders(), page, page]);
    expect(await failure(h.run())).toMatchObject({ reason: 'rejected', statusCode: 502 });
  });

  it('spaces repeated calls to one method', async () => {
    const h = harness(happy());
    await h.run();
    const [first, second] = h.requests.filter((r) => r.body.method === 'positions');
    expect(second.at - first.at).toBeGreaterThanOrEqual(FLEX_MIN_REQUEST_GAP_MS);
  });

  it('exposes the connector under the shared interface', () => {
    expect(tigerOAuthConnector.source).toBe('tiger-oauth');
    expect(typeof tigerOAuthConnector.fetchSnapshot).toBe('function');
  });
});

describe('credential checks before any request', () => {
  const tradeWrite = ['api', 'trade:write'].join('.');
  it.each<[string, string, string]>([
    [
      'the trade-write scope',
      tigerJwt({ scope: `${READ_ONLY_SCOPE} ${tradeWrite}` }),
      'not-read-only',
    ],
    ['the trade-write scope alone', tigerJwt({ scope: tradeWrite }), 'not-read-only'],
    [
      'a scope list with write access',
      tigerJwt({ scope: ['api.account:read', tradeWrite] }),
      'not-read-only',
    ],
    ['an unknown scope', tigerJwt({ scope: `${READ_ONLY_SCOPE} openid` }), 'not-read-only'],
    ['a read-write scope name', tigerJwt({ scope: 'api.trade:read_write' }), 'not-read-only'],
    ['no scope claim', tigerJwt({ scope: undefined }), 'not-read-only'],
    ['an empty scope', tigerJwt({ scope: ' ' }), 'not-read-only'],
    ['a non-text scope', tigerJwt({ scope: 42 }), 'not-read-only'],
    ['an expired token', tigerJwt({ exp: Math.floor(NOW / 1000) - 1 }), 'token-expired'],
    ['a token about to expire', tigerJwt({ exp: Math.floor(NOW / 1000) + 30 }), 'token-expired'],
    ['no expiry claim', tigerJwt({ exp: undefined }), 'token-invalid'],
    ['an opaque token', 'opaque-token-value', 'token-invalid'],
    ['a payload that is not JSON', 'aGVhZGVy.bm90LWpzb24.c2ln', 'token-invalid'],
    [
      'a payload that is a list',
      `aGVhZGVy.${Buffer.from('[1]').toString('base64url')}.c2ln`,
      'token-invalid',
    ],
    ['a token with a header break', `${TOKEN}\r\nX-Evil: 1`, 'token-invalid'],
  ])('refuses %s', async (_label, accessToken, reason) => {
    const h = harness([]);
    const error = await failure(h.run({ accessToken, account: ACCOUNT }));
    expect(error).toMatchObject({ reason, statusCode: 409 });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('accepts read scopes given as a list', async () => {
    const accessToken = tigerJwt({ scope: READ_ONLY_SCOPE.split(' ') });
    await expect(harness(happy()).run({ accessToken, account: ACCOUNT })).resolves.toMatchObject({
      source: 'tiger-oauth',
    });
  });

  it('refuses a malformed account id', async () => {
    const h = harness([]);
    for (const account of ['', '12', `${ACCOUNT}"}`, 'a b c d'])
      expect(await failure(h.run({ accessToken: TOKEN, account }))).toMatchObject({
        reason: 'account',
        statusCode: 409,
      });
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe('account checks', () => {
  it('refuses an account the connection does not include', async () => {
    const h = harness([ok({ items: accountRows().slice(1) })]);
    expect(await failure(h.run())).toMatchObject({
      reason: 'account',
      statusCode: 409,
      message: M.accountMissing,
    });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['PAPER', 'GLOBAL'])('refuses a %s account', async (accountType) => {
    const rows = accountRows();
    rows[0].accountType = accountType;
    expect(await failure(harness([ok({ items: rows })]).run())).toMatchObject({
      reason: 'account',
      statusCode: 422,
      message: M.accountType,
    });
  });

  it('refuses an account listed twice', async () => {
    const rows = accountRows();
    expect(await failure(harness([ok({ items: [rows[0], rows[0]] })]).run())).toMatchObject({
      reason: 'rejected',
    });
  });
});

describe('gateway failures', () => {
  it('retries rate limits and busy replies, then succeeds', async () => {
    const h = harness([
      { status: 429, body: gatewayReply(null, 5, 'rate limit error') },
      code(5),
      { status: 503, body: 'busy' },
      ...happy(),
    ]);
    await expect(h.run()).resolves.toMatchObject({ source: 'tiger-oauth' });
    // Other sleeps are the rate limiter's spacing.
    expect(h.sleeps.filter((ms) => TIGER_RETRY_DELAYS_MS.includes(ms))).toEqual(
      TIGER_RETRY_DELAYS_MS
    );
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(3);
  });

  it('retries Tiger’s own timeout once', async () => {
    const h = harness([accounts, code(2), ...happy().slice(1)]);
    await expect(h.run()).resolves.toMatchObject({ source: 'tiger-oauth' });
  });

  it('gives up after the last retry', async () => {
    const limited = harness(TIGER_RETRY_DELAYS_MS.map(() => code(5)).concat(code(5)));
    expect(await failure(limited.run())).toMatchObject({ reason: 'rate-limited', statusCode: 429 });
    expect(limited.fetch).toHaveBeenCalledTimes(TIGER_RETRY_DELAYS_MS.length + 1);
    const busy = harness(
      TIGER_RETRY_DELAYS_MS.map(() => ({ status: 502, body: '' })).concat({ status: 504, body: '' })
    );
    expect(await failure(busy.run())).toMatchObject({ reason: 'unavailable', statusCode: 503 });
  });

  it.each<[string, Reply, string, number]>([
    ['code 1000', code(1000), 'rejected', 502],
    ['code 1010', code(1010), 'rejected', 502],
    ['code 1', code(1), 'rejected', 502],
    ['code 4', code(4), 'forbidden', 409],
    ['code 2400', code(2400), 'token-invalid', 409],
    ['HTTP 401', { status: 401, body: '' }, 'token-invalid', 409],
    ['HTTP 403', { status: 403, body: '' }, 'forbidden', 409],
    ['HTTP 500', { status: 500, body: '' }, 'unavailable', 503],
    ['HTTP 400', { status: 400, body: '' }, 'rejected', 502],
    ['a network error', new TypeError('fetch failed'), 'unavailable', 503],
    ['a body that is not JSON', { body: '<html>Maintenance</html>' }, 'rejected', 502],
    ['a reply without a code', { body: '{"data":{}}' }, 'rejected', 502],
    ['a text code', { body: '{"code":"0","data":{}}' }, 'rejected', 502],
    ['data that is not JSON', { body: '{"code":0,"data":"{oops"}' }, 'rejected', 502],
    ['a list that is not a list', ok({ items: 'none' }), 'rejected', 502],
    ['a body that is not UTF-8', { body: '�' }, 'rejected', 502],
    [
      'a declared size over the cap',
      { body: '{}', headers: { 'content-length': String(6 * 1024 * 1024) } },
      'unsupported',
      422,
    ],
  ])('maps %s without retrying', async (_label, reply, reason, statusCode) => {
    const h = harness([reply]);
    expect(await failure(h.run())).toMatchObject({ reason, statusCode });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a body that is not valid UTF-8', async () => {
    const clock = { now: () => NOW, sleep: async () => undefined };
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]))
    );
    const error = await failure(
      fetchTigerOAuthSnapshot(
        { accessToken: TOKEN, account: ACCOUNT },
        { fetch, clock, limiter: new FlexRateLimiter(clock) }
      )
    );
    expect(error).toMatchObject({ reason: 'rejected' });
  });

  it('stops reading a reply that grows past the size cap', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sentChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sentChunks += 1;
        controller.enqueue(chunk);
      },
    });
    const clock = { now: () => NOW, sleep: async () => undefined };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(stream));
    const error = await failure(
      fetchTigerOAuthSnapshot(
        { accessToken: TOKEN, account: ACCOUNT },
        { fetch, clock, limiter: new FlexRateLimiter(clock) }
      )
    );
    expect(error).toMatchObject({ reason: 'unsupported', message: M.tooLarge });
    expect(sentChunks).toBeLessThan(10);
  });

  it('never asks for futures options, which the real gateway refuses', async () => {
    const h = harness(happy());
    await h.run();
    expect(h.requests.map((r) => r.biz.sec_type)).not.toContain('FOP');
  });

  it('logs which read Tiger refused, by method and code only', async () => {
    const h = harness([accounts, positions, code(1010, `sec_type unsupported for ${ACCOUNT}`)]);
    await expect(h.run()).rejects.toMatchObject({ reason: 'rejected' });
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith('Tiger gateway refused a request', {
      method: 'positions',
      secType: TIGER_NON_STOCK_SEC_TYPES[0],
      code: 1010,
    });
    expect(inspect(vi.mocked(logger.warn).mock.calls, { depth: 8 })).not.toContain(ACCOUNT);
  });

  it('passes on a snapshot refusal from the mapper', async () => {
    const option = ok({ items: [positionRow({ secType: 'OPT', multiplier: 100 })] });
    const h = harness([accounts, option, ...nonStockReads(), assets, option, orders]);
    expect(await failure(h.run())).toMatchObject({ reason: 'unsupported', statusCode: 422 });
  });

  it('refuses an open holding that only a non-stock read returns', async () => {
    const option = ok({ items: [positionRow({ secType: 'OPT', multiplier: 100 })] });
    const [first, ...rest] = nonStockReads();
    expect(first).toBe(noRows);
    const h = harness([accounts, positions, option, ...rest, assets, positions, orders]);
    expect(await failure(h.run())).toMatchObject({
      reason: 'unsupported',
      statusCode: 422,
      message: SNAPSHOT_MESSAGES.nonStock,
    });
  });
});

describe('token secrecy', () => {
  const echo = `Bearer ${TOKEN} account ${ACCOUNT}`;
  const scenarios: Array<[string, Reply[]]> = [
    [
      'a fetch error that quotes the request',
      [Object.assign(new TypeError(`fetch failed: ${echo}`), { cause: new Error(echo) })],
    ],
    ['an HTTP error page that echoes the request', [{ status: 502, body: `<p>${echo}</p>` }]],
    ['an error reply that echoes the token', [code(1000, echo)]],
    ['a non-JSON reply that echoes the token', [{ body: `token=${TOKEN}` }]],
    [
      'retries that end in a rate limit',
      TIGER_RETRY_DELAYS_MS.map(() => code(5, echo)).concat(code(5, echo)),
    ],
    [
      'a snapshot FolioBuddy refuses',
      [...beforeOrders(), ok({ items: [orderRow({ action: echo })] })],
    ],
  ];

  it.each(scenarios)('never exposes the token after %s', async (_label, replies) => {
    const error = await failure(harness(replies).run());
    const views = [
      error.message,
      String(error.stack),
      String(error),
      JSON.stringify(error),
      inspect(error, { depth: 10, showHidden: true }),
    ];
    for (const view of views) {
      expect(view).not.toContain(CANARY);
      expect(view).not.toContain(ACCOUNT);
    }
    expect(error.cause).toBeUndefined();
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
    expect(logged).not.toContain(CANARY);
    expect(logged).not.toContain(ACCOUNT);
  });

  it('keeps the token out of the snapshot and the logs on success', async () => {
    const snapshot = await harness([code(5), ...happy()]).run();
    expect(JSON.stringify(snapshot)).not.toContain(CANARY);
    expect(vi.mocked(logger.warn)).toHaveBeenCalled();
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
    expect(logged).not.toContain(CANARY);
    expect(logged).not.toContain(ACCOUNT);
  });
});

describe('listTigerLiveAccounts', () => {
  const rows = [
    ...accountRows(),
    { account: '20990003', accountType: 'PAPER', capability: 'RegTMargin', status: 'Funded' },
  ];
  function list(token: string, reply: Reply = ok({ items: rows })) {
    const clock = { now: () => NOW, sleep: async () => undefined };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (reply instanceof Error) throw reply;
      return new Response(reply.body, { status: reply.status ?? 200 });
    });
    const deps = { fetch, clock, limiter: new FlexRateLimiter(clock) };
    return { fetch, run: () => listTigerLiveAccounts(token, deps) };
  }

  it('returns the live universal accounts the token names', async () => {
    const h = list(TOKEN);
    expect(await h.run()).toEqual([ACCOUNT]);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const init = h.fetch.mock.calls[0][1]!;
    expect(JSON.parse(String(init.body)).method).toBe('accounts');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('returns every live universal account when the token names none', async () => {
    for (const accounts of [undefined, [], 'all', [{ account: ACCOUNT }]])
      expect(await list(tigerJwt({ accounts })).run()).toEqual([ACCOUNT, '99990002']);
  });

  it('never returns an account the gateway does not report', async () => {
    expect(await list(tigerJwt({ accounts: ['12345678'] })).run()).toEqual([]);
  });

  it('refuses a token that is not read-only before any request', async () => {
    const h = list(tigerJwt({ scope: `${READ_ONLY_SCOPE} api.trade:write` }));
    expect((await failure(h.run())).reason).toBe('not-read-only');
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('refuses a reply it cannot read', async () => {
    for (const items of [[{ account: ACCOUNT }], [{ account: 'bad id!', accountType: 'STANDARD' }]])
      expect((await failure(list(TOKEN, ok({ items })).run())).reason).toBe('rejected');
  });
});
