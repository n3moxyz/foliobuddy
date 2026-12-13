import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../lib/logger.js';
import {
  TIGER_LOGIN_SCOPES,
  TIGER_OAUTH_ISSUER,
  discoverTigerAuth,
  pollTigerDeviceToken,
  refreshTigerGrant,
  registerTigerClient,
  revokeTigerRefreshToken,
  startTigerDeviceLogin,
  tigerClientId,
  type TigerAuthMetadata,
} from '../services/brokers/tigerAuth.js';
import { TigerOAuthError } from '../services/brokers/tigerOAuth.js';
import { READ_ONLY_SCOPE, TIGER_FIXTURE_NOW as NOW, tigerJwt } from './helpers/tiger.js';

// Fictional values. Each is distinctive, so a leak anywhere is easy to find.
const CLIENT = 'fake-client-id-0001';
const ACCESS = tigerJwt({ jti: 'leak-canary-access-51c' });
const REFRESH = 'fake-refresh-canary-8d2e41b7';
const NEW_REFRESH = 'fake-refresh-rotated-93af00c1';
const DEVICE_CODE = 'fake-device-canary-6b1f9e02';
const SECRETS = [ACCESS.split('.')[1], REFRESH, NEW_REFRESH, DEVICE_CODE];

const DISCOVERY = `${TIGER_OAUTH_ISSUER}/.well-known/oauth-authorization-server`;
const TOKEN_URL = `${TIGER_OAUTH_ISSUER}/oauth2/token`;
const DEVICE_URL = `${TIGER_OAUTH_ISSUER}/oauth2/device_authorization`;
const REVOKE_URL = `${TIGER_OAUTH_ISSUER}/oauth2/revoke`;
const REGISTER_URL = `${TIGER_OAUTH_ISSUER}/connect/register`;
const metadata = (overrides: Record<string, unknown> = {}) => ({
  issuer: TIGER_OAUTH_ISSUER,
  token_endpoint: TOKEN_URL,
  device_authorization_endpoint: DEVICE_URL,
  revocation_endpoint: REVOKE_URL,
  registration_endpoint: REGISTER_URL,
  ...overrides,
});

type Reply = { status?: number; json?: unknown; text?: string } | Error;
interface Sent {
  url: string;
  init: RequestInit;
  form: Record<string, string>;
}

/** Answers each URL from its own list of replies, in order. */
function harness(routes: Record<string, Reply[]>) {
  const sent: Sent[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = String(input);
    sent.push({
      url,
      init: init!,
      form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))),
    });
    const reply = routes[url]?.shift();
    if (!reply) throw new Error(`unexpected request to ${url}`);
    if (reply instanceof Error) throw reply;
    return new Response(reply.text ?? JSON.stringify(reply.json), { status: reply.status ?? 200 });
  });
  return {
    fetch,
    sent,
    deps: { fetch, now: () => NOW },
    to: (url: string) => sent.filter((s) => s.url === url),
  };
}

const tokens = (overrides: Record<string, unknown> = {}) => ({
  access_token: ACCESS,
  refresh_token: REFRESH,
  token_type: 'Bearer',
  expires_in: 3600,
  scope: READ_ONLY_SCOPE,
  ...overrides,
});
const device = (overrides: Record<string, unknown> = {}) => ({
  device_code: DEVICE_CODE,
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://www.example-tiger.test/device',
  verification_uri_complete: 'https://www.example-tiger.test/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
  ...overrides,
});
const login = { metadata: metadata() as TigerAuthMetadata, deviceCode: DEVICE_CODE };

async function failure(promise: Promise<unknown>): Promise<TigerOAuthError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TigerOAuthError);
    return error as TigerOAuthError;
  }
  throw new Error('Expected the call to fail');
}

function expectNoSecret(...values: unknown[]) {
  const logged = JSON.stringify(Object.values(logger).flatMap((fn) => vi.mocked(fn).mock.calls));
  for (const view of [logged, ...values.map((value) => inspect(value, { depth: 10 }))])
    for (const secret of SECRETS) expect(view).not.toContain(secret);
}

beforeEach(() => vi.clearAllMocks());

describe('tigerClientId', () => {
  it('reads a well-formed id and refuses anything else', () => {
    expect(tigerClientId({ TIGER_OAUTH_CLIENT_ID: ` ${CLIENT} ` })).toBe(CLIENT);
    for (const value of [undefined, '', 'abc', 'has space', 'semi;colon', 'x'.repeat(201)])
      expect(tigerClientId({ TIGER_OAUTH_CLIENT_ID: value })).toBeNull();
  });
});

describe('discoverTigerAuth', () => {
  it('accepts endpoints on the issuer host only', async () => {
    const h = harness({ [DISCOVERY]: [{ json: metadata() }] });
    expect(await discoverTigerAuth(h.deps)).toEqual(metadata());
    expect(h.sent[0].init).toMatchObject({ method: 'GET', redirect: 'error' });
  });

  it.each([
    ['another issuer', { issuer: 'https://evil.example' }],
    ['a token endpoint on another host', { token_endpoint: 'https://evil.example/token' }],
    ['a look-alike host', { token_endpoint: `${TIGER_OAUTH_ISSUER}.evil.example/token` }],
    [
      'a plain-HTTP endpoint',
      { device_authorization_endpoint: 'http://openapi-oauth2.tigerfintech.com/d' },
    ],
    ['a revocation endpoint on another host', { revocation_endpoint: 'https://evil.example/r' }],
    ['a missing token endpoint', { token_endpoint: undefined }],
  ])('refuses %s', async (_label, overrides) => {
    const h = harness({ [DISCOVERY]: [{ json: metadata(overrides) }] });
    expect((await failure(discoverTigerAuth(h.deps))).reason).toBe('rejected');
  });

  it('maps an outage and a network error to unavailable', async () => {
    for (const reply of [{ status: 503, text: 'down' }, new Error(`boom ${REFRESH}`)] as Reply[]) {
      const error = await failure(discoverTigerAuth(harness({ [DISCOVERY]: [reply] }).deps));
      expect(error.reason).toBe('unavailable');
      expect(error.cause).toBeUndefined();
      expectNoSecret(error);
    }
  });
});

describe('startTigerDeviceLogin', () => {
  it('asks for the read scopes only and returns the code and link', async () => {
    const h = harness({ [DISCOVERY]: [{ json: metadata() }], [DEVICE_URL]: [{ json: device() }] });
    const started = await startTigerDeviceLogin(CLIENT, h.deps);
    expect(h.to(DEVICE_URL)[0].form).toEqual({
      client_id: CLIENT,
      scope: 'api.basic:read api.account:read api.trade:read',
    });
    expect(TIGER_LOGIN_SCOPES.every((scope) => scope.endsWith(':read'))).toBe(true);
    expect(started).toMatchObject({
      deviceCode: DEVICE_CODE,
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://www.example-tiger.test/device?user_code=ABCD-EFGH',
      expiresInMs: 600_000,
      intervalMs: 5_000,
    });
  });

  it('falls back to the plain link and clamps the times', async () => {
    const reply = device({
      verification_uri_complete: undefined,
      expires_in: 999_999,
      interval: 0.01,
    });
    const h = harness({ [DISCOVERY]: [{ json: metadata() }], [DEVICE_URL]: [{ json: reply }] });
    expect(await startTigerDeviceLogin(CLIENT, h.deps)).toMatchObject({
      verificationUri: 'https://www.example-tiger.test/device',
      expiresInMs: 1_800_000,
      intervalMs: 1_000,
    });
  });

  it.each([
    ['a link that is not HTTPS', { verification_uri: 'http://www.example-tiger.test/device' }],
    ['a script link', { verification_uri_complete: 'javascript:alert(1)' }],
    ['a user code with markup', { user_code: '<b>ABCD</b>' }],
    ['no device code', { device_code: undefined }],
  ])('refuses %s', async (_label, overrides) => {
    const h = harness({
      [DISCOVERY]: [{ json: metadata() }],
      [DEVICE_URL]: [{ json: device(overrides) }],
    });
    expect((await failure(startTigerDeviceLogin(CLIENT, h.deps))).reason).toBe('rejected');
    expectNoSecret();
  });

  it('logs only a fixed code when Tiger refuses the client', async () => {
    const h = harness({
      [DISCOVERY]: [{ json: metadata() }],
      [DEVICE_URL]: [
        { status: 400, json: { error: 'invalid_client', error_description: REFRESH } },
      ],
    });
    expect((await failure(startTigerDeviceLogin(CLIENT, h.deps))).reason).toBe('rejected');
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith('Tiger device login refused', {
      status: 400,
      code: 'invalid_client',
    });
    expectNoSecret();
  });
});

describe('pollTigerDeviceToken', () => {
  const poll = (reply: Reply, extra: Record<string, Reply[]> = {}) => {
    const h = harness({ [TOKEN_URL]: [reply], ...extra });
    return { h, run: () => pollTigerDeviceToken(login, CLIENT, h.deps) };
  };

  it('sends the device code and returns the read-only tokens', async () => {
    const { h, run } = poll({ json: tokens({ refresh_expires_in: 1_296_000 }) });
    expect(await run()).toEqual({
      status: 'granted',
      grant: { accessToken: ACCESS, refreshToken: REFRESH, refreshLifetimeMs: 1_296_000_000 },
    });
    expect(h.sent[0].form).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: DEVICE_CODE,
      client_id: CLIENT,
    });
  });

  it('keeps waiting while the owner has not approved', async () => {
    expect(await poll({ status: 400, json: { error: 'authorization_pending' } }).run()).toEqual({
      status: 'pending',
    });
    expect(await poll({ status: 400, json: { error: 'slow_down' } }).run()).toEqual({
      status: 'slow-down',
    });
  });

  it.each([
    ['access_denied', 'denied'],
    ['expired_token', 'login-expired'],
    ['invalid_client', 'rejected'],
    ['<script>', 'rejected'],
  ])('maps %s to %s', async (error, reason) => {
    expect((await failure(poll({ status: 400, json: { error } }).run())).reason).toBe(reason);
  });

  it('maps rate limits and outages', async () => {
    expect((await failure(poll({ status: 429, text: '' }).run())).reason).toBe('rate-limited');
    expect((await failure(poll({ status: 502, text: '' }).run())).reason).toBe('unavailable');
    expect((await failure(poll(new Error('socket')).run())).reason).toBe('unavailable');
  });

  it.each([
    ['a write scope in the reply', tokens({ scope: `${READ_ONLY_SCOPE} api.trade:write` })],
    [
      'a write scope in the token',
      tokens({ access_token: tigerJwt({ scope: 'api.trade:write' }) }),
    ],
    ['a token with no scope claim', tokens({ access_token: tigerJwt({ scope: undefined }) })],
  ])('revokes and refuses %s', async (_label, reply) => {
    const { h, run } = poll({ json: reply }, { [REVOKE_URL]: [{ json: {} }, { json: {} }] });
    expect((await failure(run())).reason).toBe('not-read-only');
    expect(h.to(REVOKE_URL).map((sent) => sent.form)).toEqual([
      { token: REFRESH, token_type_hint: 'refresh_token', client_id: CLIENT },
      { token: reply.access_token, token_type_hint: 'access_token', client_id: CLIENT },
    ]);
    expectNoSecret();
  });

  it('refuses a login with no refresh token, and revokes its access token', async () => {
    const { h, run } = poll(
      { json: tokens({ refresh_token: undefined }) },
      { [REVOKE_URL]: [{ json: {} }] }
    );
    expect((await failure(run())).reason).toBe('rejected');
    expect(h.to(REVOKE_URL)).toHaveLength(1);
  });

  it('never exposes a token or the device code in an error', async () => {
    const echo = `${DEVICE_CODE} ${REFRESH} ${ACCESS}`;
    const replies: Reply[] = [
      { status: 400, json: { error: 'invalid_grant', error_description: echo } },
      { status: 500, text: echo },
      { text: `not json ${echo}` },
      new Error(echo),
    ];
    for (const reply of replies) {
      const error = await failure(poll(reply).run());
      expect(error.cause).toBeUndefined();
      expectNoSecret(error, error.stack, JSON.stringify(error));
    }
  });
});

describe('refreshTigerGrant', () => {
  const refresh = (reply: Reply, extra: Record<string, Reply[]> = {}) => {
    const h = harness({ [DISCOVERY]: [{ json: metadata() }], [TOKEN_URL]: [reply], ...extra });
    return { h, run: () => refreshTigerGrant(CLIENT, REFRESH, h.deps) };
  };

  it('keeps the old refresh token when Tiger sends no new one', async () => {
    const { h, run } = refresh({ json: tokens({ refresh_token: undefined }) });
    expect(await run()).toEqual({
      accessToken: ACCESS,
      refreshToken: REFRESH,
      refreshLifetimeMs: undefined,
    });
    expect(h.to(TOKEN_URL)[0].form).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH,
      client_id: CLIENT,
    });
  });

  it('returns the refresh token Tiger issued in its place', async () => {
    const { run } = refresh({ json: tokens({ refresh_token: NEW_REFRESH }) });
    expect((await run()).refreshToken).toBe(NEW_REFRESH);
  });

  it('reports an ended grant as expired', async () => {
    const { run } = refresh({ status: 400, json: { error: 'invalid_grant' } });
    const error = await failure(run());
    expect(error.reason).toBe('token-expired');
    expect(error.message).toMatch(/Reconnect Tiger/);
  });

  it('revokes and refuses a refresh that widens the scopes', async () => {
    const { h, run } = refresh(
      { json: tokens({ refresh_token: NEW_REFRESH, scope: 'api.trade:write' }) },
      { [REVOKE_URL]: [{ json: {} }, { json: {} }] }
    );
    expect((await failure(run())).reason).toBe('not-read-only');
    expect(h.to(REVOKE_URL)[0].form.token).toBe(NEW_REFRESH);
    expectNoSecret();
  });
});

describe('revokeTigerRefreshToken', () => {
  const revoke = (routes: Record<string, Reply[]>) => {
    const h = harness(routes);
    return { h, run: () => revokeTigerRefreshToken(CLIENT, REFRESH, h.deps) };
  };

  it('confirms a revocation Tiger accepted', async () => {
    const { h, run } = revoke({
      [DISCOVERY]: [{ json: metadata() }],
      [REVOKE_URL]: [{ json: {} }],
    });
    expect(await run()).toBe(true);
    expect(h.to(REVOKE_URL)[0].form).toEqual({
      token: REFRESH,
      token_type_hint: 'refresh_token',
      client_id: CLIENT,
    });
  });

  it('answers false, and never throws, when Tiger does not confirm', async () => {
    const cases: Record<string, Reply[]>[] = [
      { [DISCOVERY]: [{ json: metadata() }], [REVOKE_URL]: [{ status: 500, text: REFRESH }] },
      { [DISCOVERY]: [{ json: metadata() }], [REVOKE_URL]: [new Error(REFRESH)] },
      { [DISCOVERY]: [{ json: metadata({ revocation_endpoint: undefined }) }] },
      { [DISCOVERY]: [new Error('offline')] },
    ];
    for (const routes of cases) expect(await revoke(routes).run()).toBe(false);
    expectNoSecret();
  });
});

describe('registerTigerClient', () => {
  it('registers a public device-login client with the read scopes', async () => {
    const h = harness({
      [DISCOVERY]: [{ json: metadata() }],
      [REGISTER_URL]: [{ status: 201, json: { client_id: CLIENT } }],
    });
    expect(await registerTigerClient('FolioBuddy', h.deps)).toBe(CLIENT);
    expect(JSON.parse(String(h.to(REGISTER_URL)[0].init.body))).toEqual({
      client_name: 'FolioBuddy',
      grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'],
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      scope: 'api.basic:read api.account:read api.trade:read',
    });
  });

  it('fails when Tiger returns no client id', async () => {
    const h = harness({
      [DISCOVERY]: [{ json: metadata() }],
      [REGISTER_URL]: [{ status: 400, json: { error: 'invalid_client_metadata' } }],
    });
    expect((await failure(registerTigerClient('FolioBuddy', h.deps))).reason).toBe('rejected');
  });
});
