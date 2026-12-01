import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../lib/logger.js';
import {
  FLEX_FETCH_MESSAGES as M,
  FLEX_MAX_REQUESTS_PER_WINDOW,
  FLEX_MIN_REQUEST_GAP_MS,
  FLEX_POLL_DELAYS_MS,
  FLEX_RATE_WINDOW_MS,
  FlexRateLimiter,
  IbkrFlexError,
  fetchIbkrFlexSnapshot,
  ibkrFlexConnector,
} from '../services/brokers/ibkrFlex.js';
import { ibkrFlexReportSnapshot } from '../services/brokers/ibkrFlexReport.js';
import { FLEX_FIXTURE_NOW as NOW, flexReport, flexStatusXml } from './helpers/ibkrFlex.js';

// Fictional credentials. The token is distinctive so a leak anywhere is easy to find.
const TOKEN = 'faketoken1234567890abcdef';
const QUERY = '424242';
const REFERENCE = '1234567890';

type Reply = { status?: number; body: string; headers?: Record<string, string> } | Error;
const ok = (body: string): Reply => ({ body });
const sent = ok(flexStatusXml('Success', '', REFERENCE));
const code = (value: string, status: 'Warn' | 'Fail' = 'Fail') => ok(flexStatusXml(status, value));

function harness(replies: Reply[]) {
  let time = NOW;
  const sleeps: number[] = [];
  const requests: Array<{ at: number; url: URL }> = [];
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    requests.push({ at: time, url: new URL(String(input)) });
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
    run: (credential = { token: TOKEN, queryId: QUERY }) => fetchIbkrFlexSnapshot(credential, deps),
  };
}

async function failure(promise: Promise<unknown>): Promise<IbkrFlexError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(IbkrFlexError);
    return error as IbkrFlexError;
  }
  throw new Error('Expected the fetch to fail');
}

beforeEach(() => vi.clearAllMocks());

describe('fetchIbkrFlexSnapshot', () => {
  it('requests the report, polls until ready and returns the snapshot', async () => {
    const h = harness([sent, code('1019', 'Warn'), ok(flexReport())]);
    const snapshot = await h.run();
    expect(snapshot).toEqual(ibkrFlexReportSnapshot(flexReport(), NOW));
    expect(h.requests.map(({ url }) => `${url.origin}${url.pathname}`)).toEqual([
      'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest',
      'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement',
      'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement',
    ]);
    expect(h.requests.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([
      { t: TOKEN, q: QUERY, v: '3' },
      { t: TOKEN, q: REFERENCE, v: '3' },
      { t: TOKEN, q: REFERENCE, v: '3' },
    ]);
    expect(h.sleeps).toEqual(FLEX_POLL_DELAYS_MS.slice(0, 2));
    const init = h.fetch.mock.calls[0][1];
    expect(init).toMatchObject({ redirect: 'error' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('retries SendRequest on "try again shortly" codes', async () => {
    const h = harness([code('1001'), code('1009', 'Warn'), sent, ok(flexReport())]);
    await expect(h.run()).resolves.toMatchObject({ source: 'ibkr-flex' });
    expect(h.fetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['1012', 'token-expired', 409, M.tokenExpired],
    ['1013', 'ip-changed', 409, M.ipChanged],
    ['1015', 'token-invalid', 409, M.tokenInvalid],
    ['1014', 'query-invalid', 409, M.queryInvalid],
    ['1025', 'rate-limited', 429, M.rateLimited],
    ['1003', 'unavailable', 503, M.unavailable],
    ['1020', 'rejected', 502, M.rejected],
  ])('maps error %s to %s without retrying', async (errorCode, reason, statusCode, message) => {
    const h = harness([code(errorCode)]);
    expect(await failure(h.run())).toMatchObject({ reason, statusCode, message });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('maps a credential error during GetStatement the same way', async () => {
    const h = harness([sent, code('1012')]);
    expect(await failure(h.run())).toMatchObject({ reason: 'token-expired', statusCode: 409 });
  });

  it('gives up after three SendRequest attempts', async () => {
    const busy = harness([code('1009'), code('1009'), code('1009')]);
    expect(await failure(busy.run())).toMatchObject({ reason: 'unavailable', statusCode: 503 });
    expect(busy.fetch).toHaveBeenCalledTimes(3);
    const limited = harness([code('1018'), code('1018'), code('1018')]);
    expect(await failure(limited.run())).toMatchObject({ reason: 'rate-limited', statusCode: 429 });
  });

  it('stops polling within one rate-limit window', async () => {
    const h = harness([sent, ...FLEX_POLL_DELAYS_MS.map(() => code('1019', 'Warn'))]);
    expect(await failure(h.run())).toMatchObject({ reason: 'unavailable', statusCode: 503 });
    expect(h.fetch).toHaveBeenCalledTimes(1 + FLEX_POLL_DELAYS_MS.length);
    expect(1 + FLEX_POLL_DELAYS_MS.length).toBeLessThanOrEqual(FLEX_MAX_REQUESTS_PER_WINDOW);
  });

  it('refuses bad HTTP, unreadable and malformed replies', async () => {
    const cases: Array<[Reply[], string, number]> = [
      [[{ status: 500, body: 'oops' }], 'unavailable', 503],
      [[new TypeError('fetch failed')], 'unavailable', 503],
      [[ok('<html><body>Maintenance</body></html>')], 'rejected', 502],
      [[ok('not xml at all')], 'rejected', 502],
      [[ok(flexStatusXml('Success', '', ''))], 'rejected', 502],
      [[ok(flexStatusXml('Success', '', '12ab'))], 'rejected', 502],
      [
        [sent, ok('<FlexStatementResponse><Status>Warn</Status></FlexStatementResponse>')],
        'rejected',
        502,
      ],
      [
        [
          ok(
            flexStatusXml('Success', '', REFERENCE).replace(
              '</Status>',
              '</Status><Status>Fail</Status>'
            )
          ),
        ],
        'rejected',
        502,
      ],
      [
        [{ body: 'x', headers: { 'content-length': String(21 * 1024 * 1024) } }],
        'unsupported',
        422,
      ],
    ];
    for (const [replies, reason, statusCode] of cases)
      expect(await failure(harness(replies).run())).toMatchObject({ reason, statusCode });
  });

  it('stops reading a reply that grows past the size cap', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97);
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
      fetchIbkrFlexSnapshot(
        { token: TOKEN, queryId: QUERY },
        { fetch, clock, limiter: new FlexRateLimiter(clock) }
      )
    );
    expect(error).toMatchObject({ reason: 'unsupported', message: M.tooLarge });
    expect(sentChunks).toBeLessThan(25);
  });

  it('checks the credential shape before contacting IBKR', async () => {
    const h = harness([]);
    expect(await failure(h.run({ token: 'short', queryId: QUERY }))).toMatchObject({
      reason: 'token-invalid',
    });
    expect(await failure(h.run({ token: `${TOKEN}&q=1`, queryId: QUERY }))).toMatchObject({
      reason: 'token-invalid',
    });
    expect(await failure(h.run({ token: TOKEN, queryId: '42&v=9' }))).toMatchObject({
      reason: 'query-invalid',
    });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('exposes the connector under the shared interface', () => {
    expect(ibkrFlexConnector.source).toBe('ibkr-flex');
    expect(typeof ibkrFlexConnector.fetchSnapshot).toBe('function');
  });
});

describe('token secrecy', () => {
  const echo = `https://ndcdyn.interactivebrokers.com/x?t=${TOKEN}&q=${QUERY}&v=3`;
  const scenarios: Array<[string, Reply[]]> = [
    [
      'a fetch error that quotes the URL',
      [Object.assign(new TypeError(`fetch failed: ${echo}`), { cause: new Error(echo) })],
    ],
    ['an HTTP error page that echoes the URL', [{ status: 502, body: `<p>${echo}</p>` }]],
    [
      'an error reply that echoes the token',
      [
        ok(
          `<FlexStatementResponse><Status>Fail</Status><ErrorCode>1015</ErrorCode><ErrorMessage>${TOKEN}</ErrorMessage></FlexStatementResponse>`
        ),
      ],
    ],
    ['a non-XML reply that echoes the token', [ok(`token=${TOKEN}`)]],
    ['a retry then expiry', [code('1019', 'Warn'), code('1012')]],
    [
      'a report that never finishes',
      [sent, ...FLEX_POLL_DELAYS_MS.map(() => code('1019', 'Warn'))],
    ],
    ['a report FolioBuddy refuses', [sent, ok(flexReport().replace('type="AF"', 'type="TCF"'))]],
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
    for (const view of views) expect(view).not.toContain(TOKEN);
    expect(error.cause).toBeUndefined();
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
    expect(logged).not.toContain(TOKEN);
  });

  it('keeps the token out of the snapshot and the logs on success', async () => {
    const snapshot = await harness([
      code('1009'),
      sent,
      code('1019', 'Warn'),
      ok(flexReport()),
    ]).run();
    expect(JSON.stringify(snapshot)).not.toContain(TOKEN);
    expect(vi.mocked(logger.warn)).toHaveBeenCalled();
    const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
    expect(logged).not.toContain(TOKEN);
  });
});

describe('FlexRateLimiter', () => {
  function limiterClock() {
    let time = 0;
    return {
      clock: {
        now: () => time,
        sleep: async (ms: number) => {
          time += ms;
        },
      },
      advance: (ms: number) => (time += ms),
    };
  }

  it('spaces requests for one token and caps them per window', async () => {
    const { clock } = limiterClock();
    const limiter = new FlexRateLimiter(clock);
    const times: number[] = [];
    await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter.acquire('token-a').then(() => times.push(clock.now()))
      )
    );
    for (let i = 1; i < times.length; i += 1)
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(FLEX_MIN_REQUEST_GAP_MS);
    // The 11th request waits until the 1st leaves the window.
    expect(times[10] - times[0]).toBeGreaterThanOrEqual(FLEX_RATE_WINDOW_MS);
  });

  it('does not delay a different token', async () => {
    const { clock } = limiterClock();
    const limiter = new FlexRateLimiter(clock);
    await limiter.acquire('token-a');
    const before = clock.now();
    await limiter.acquire('token-b');
    expect(clock.now()).toBe(before);
  });

  it('forgets idle tokens after the window', async () => {
    const { clock, advance } = limiterClock();
    const limiter = new FlexRateLimiter(clock);
    await limiter.acquire('token-a');
    advance(FLEX_RATE_WINDOW_MS);
    await limiter.acquire('token-b');
    const windows = (limiter as unknown as { windows: Map<string, unknown> }).windows;
    expect([...windows.keys()]).toEqual(['token-b']);
  });
});
