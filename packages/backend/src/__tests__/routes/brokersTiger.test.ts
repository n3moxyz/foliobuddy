import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brokerCredentialTable } from '../helpers/brokerCredentialTable.js';

const table = vi.hoisted(() => ({
  current: null as ReturnType<typeof brokerCredentialTable> | null,
}));
const mocks = vi.hoisted(() => ({
  autoSync: { deleteAutoSyncs: vi.fn(), markAutoSyncReviewed: vi.fn(), latestAutoSyncs: vi.fn() },
  startLogin: vi.fn(),
  pollToken: vi.fn(),
  refresh: vi.fn(),
  revoke: vi.fn(),
  liveAccounts: vi.fn(),
  fetchSnapshot: vi.fn(),
  captureException: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../lib/prisma.js', () => ({
  prisma: {
    get brokerCredential() {
      return table.current!.delegate;
    },
  },
}));
vi.mock('../../lib/logger.js', () => ({ logger: mocks.logger }));
vi.mock('../../services/brokers/autoSyncRecord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/autoSyncRecord.js')>()),
  ...mocks.autoSync,
}));
vi.mock('../../lib/sentry.js', () => ({
  Sentry: { captureException: mocks.captureException },
  initSentry: vi.fn(),
}));
vi.mock('../../services/brokers/tigerAuth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/tigerAuth.js')>()),
  startTigerDeviceLogin: mocks.startLogin,
  pollTigerDeviceToken: mocks.pollToken,
  refreshTigerGrant: mocks.refresh,
  revokeTigerRefreshToken: mocks.revoke,
}));
vi.mock('../../services/brokers/tigerOAuth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/tigerOAuth.js')>()),
  listTigerLiveAccounts: mocks.liveAccounts,
  tigerOAuthConnector: { source: 'tiger-oauth', fetchSnapshot: mocks.fetchSnapshot },
}));

const { default: brokersRouter, brokersErrorHandler } = await import('../../routes/brokers.js');
const { errorHandler } = await import('../../middleware/errorHandler.js');
const { tigerJobQueue } = await import('../../services/brokers/flexJobQueue.js');
const { tigerLogins, resetTigerCheckCooldown } =
  await import('../../services/brokers/tigerConnection.js');
const { TigerOAuthError } = await import('../../services/brokers/tigerOAuth.js');

// Fictional values, distinctive so a leak anywhere is easy to find.
const CLIENT = 'fake-client-id-0001';
const DEVICE_CODE = 'fake-device-canary-6b1f9e02';
const REFRESH = 'fake-refresh-canary-8d2e41b7';
const ACCESS = 'fake-access-canary-51c0aa';
const ACCOUNT = '99990001';
const SECRETS = [DEVICE_CODE, REFRESH, ACCESS, ACCOUNT];
const PATH = '/api/v1/brokers/tiger';
const ALICE = 'user-alice';
const BOB = 'user-bob';
const LINK = 'https://www.example-tiger.test/device?user_code=ABCD-EFGH';

/** Same order as index.ts: JSON parser, router, broker error handler, shared handler. */
function testApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.userId = req.header('x-test-user') ?? ALICE;
    next();
  });
  app.use('/api/v1/brokers', brokersRouter);
  app.use('/api/v1/brokers', brokersErrorHandler);
  app.use(errorHandler);
  return app;
}
const app = testApp();
const as = (userId: string) => ({ 'x-test-user': userId });

const seen: string[] = [];
const record = <T extends { text: string }>(response: T) => (seen.push(response.text), response);
function expectNoSecret() {
  const logged = inspect(
    Object.values(mocks.logger).map((fn) => fn.mock.calls),
    { depth: 8 }
  );
  for (const text of [...seen, logged])
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  expect(mocks.captureException).not.toHaveBeenCalled();
}

const snapshot = (accountRef = '0001') => ({ version: 1, source: 'tiger-oauth', accountRef });
const tigerRow = (userId = ALICE) => table.current!.row(userId, 'tiger-oauth');
const settle = async () => {
  await tigerLogins.idle();
  await tigerJobQueue.idle();
};
/** A poll Tiger has not answered yet. The cleanup releases it, so no login outlives a test. */
const held: Array<(value: unknown) => void> = [];
const heldPoll = () => new Promise((resolve) => held.push(resolve));
/** Starts a login that Tiger approves at the first poll, and waits for it to be saved. */
async function connect(userId = ALICE) {
  record(await request(app).post(`${PATH}/login`).set(as(userId)).expect(202));
  await settle();
  // A later login or check in the same test is past both cooldowns.
  tigerLogins.resetCooldowns();
  resetTigerCheckCooldown();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-14T02:00:00.000Z'));
  table.current = brokerCredentialTable();
  tigerLogins.resetCooldowns();
  resetTigerCheckCooldown();
  process.env.BROKER_TOKEN_KEY = randomBytes(32).toString('base64');
  process.env.TIGER_OAUTH_CLIENT_ID = CLIENT;
  // Connecting Tiger is limited to admins. The admin tests below use another user.
  process.env.ADMIN_USER_IDS = `${ALICE}, ${BOB}`;
  mocks.startLogin.mockResolvedValue({
    metadata: {},
    deviceCode: DEVICE_CODE,
    userCode: 'ABCD-EFGH',
    verificationUri: LINK,
    expiresInMs: 600_000,
    intervalMs: 1,
  });
  mocks.pollToken.mockResolvedValue({
    status: 'granted',
    grant: { accessToken: ACCESS, refreshToken: REFRESH },
  });
  mocks.liveAccounts.mockResolvedValue([ACCOUNT]);
  mocks.refresh.mockImplementation(async (_client: string, refreshToken: string) => ({
    accessToken: ACCESS,
    refreshToken,
  }));
  mocks.revoke.mockResolvedValue(true);
  mocks.fetchSnapshot.mockResolvedValue(snapshot());
  seen.length = 0;
});
afterEach(async () => {
  for (const userId of [ALICE, BOB]) tigerLogins.cancel(userId);
  for (const release of held.splice(0)) release({ status: 'pending' });
  await settle();
  expectNoSecret();
  vi.useRealTimers();
});
afterAll(() => {
  delete process.env.BROKER_TOKEN_KEY;
  delete process.env.TIGER_OAUTH_CLIENT_ID;
  delete process.env.ADMIN_USER_IDS;
});

describe('status', () => {
  it('reports not connected before a login', async () => {
    const response = record(await request(app).get(PATH).expect(200));
    expect(response.body).toEqual({
      available: true,
      canConnect: true,
      connector: 'tiger-oauth',
      connected: false,
      testing: false,
      login: null,
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['the encryption key', 'BROKER_TOKEN_KEY'],
    ['the Tiger client id', 'TIGER_OAUTH_CLIENT_ID'],
  ])('turns Tiger off without %s, and touches no table', async (_label, name) => {
    delete process.env[name];
    expect(record(await request(app).get(PATH).expect(200)).body).toEqual({
      available: false,
      connector: 'tiger-oauth',
    });
    for (const call of [
      request(app).post(`${PATH}/login`),
      request(app).delete(`${PATH}/login`),
      request(app).post(`${PATH}/test`),
      request(app).delete(PATH),
    ])
      expect(record(await call.expect(503)).body).toEqual({
        error: 'Broker connections are not available on this server.',
      });
    expect(table.current!.calls()).toBe(0);
    expect(mocks.startLogin).not.toHaveBeenCalled();
  });
});

describe('login', () => {
  it('shows the code and link while Tiger waits for approval', async () => {
    mocks.pollToken.mockImplementation(heldPoll);
    const response = record(await request(app).post(`${PATH}/login`).expect(202));
    expect(mocks.startLogin).toHaveBeenCalledWith(CLIENT);
    expect(response.body).toEqual({
      available: true,
      canConnect: true,
      connector: 'tiger-oauth',
      connected: false,
      testing: false,
      login: {
        state: 'pending',
        userCode: 'ABCD-EFGH',
        verificationUri: LINK,
        expiresAt: '2026-12-14T02:10:00.000Z',
      },
    });
    // A second start answers with the same login, and other users see nothing of it.
    record(await request(app).post(`${PATH}/login`).expect(202));
    expect(mocks.startLogin).toHaveBeenCalledTimes(1);
    expect(record(await request(app).get(PATH).set(as(BOB)).expect(200)).body.login).toBeNull();
  });

  it('saves the approved login, binds its one account and checks the connection', async () => {
    await connect();
    expect(mocks.liveAccounts).toHaveBeenCalledWith(ACCESS);
    expect(mocks.refresh).toHaveBeenCalledWith(CLIENT, REFRESH);
    expect(mocks.fetchSnapshot).toHaveBeenCalledWith({ accessToken: ACCESS, account: ACCOUNT });
    const response = record(await request(app).get(PATH).expect(200));
    expect(response.body).toEqual({
      available: true,
      canConnect: true,
      connector: 'tiger-oauth',
      connected: true,
      accountIdLast4: '0001',
      // Tiger's documented refresh-token lifetime: 15 days.
      expiresOn: '2026-12-29',
      lastResult: 'ok',
      lastResultAt: '2026-12-14T02:00:00.000Z',
      testing: false,
      login: null,
    });
    const row = tigerRow()!;
    expect(row.iv).toHaveLength(12);
    expect(inspect({ ...row, ciphertext: row.ciphertext.toString('latin1') })).not.toContain(
      REFRESH
    );
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(tigerRow(BOB)).toBeUndefined();
  });

  it('saves nothing and revokes the tokens for no live account', async () => {
    mocks.liveAccounts.mockResolvedValue([]);
    await connect();
    const response = record(await request(app).get(PATH).expect(200));
    expect(response.body).toMatchObject({
      connected: false,
      login: { state: 'failed', reason: 'no-account' },
    });
    expect(tigerRow()).toBeUndefined();
    expect(mocks.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
  });

  it('offers a repeated account once, and refuses an absurd number of accounts', async () => {
    mocks.liveAccounts.mockResolvedValue([ACCOUNT, ACCOUNT]);
    await connect();
    expect(record(await request(app).get(PATH).expect(200)).body).toMatchObject({
      connected: true,
      login: null,
    });
    mocks.liveAccounts.mockResolvedValue(Array.from({ length: 21 }, (_, i) => `8888${1000 + i}`));
    await connect();
    expect(record(await request(app).get(PATH).expect(200)).body.login).toEqual({
      state: 'failed',
      reason: 'rejected',
    });
  });

  describe('a login that covers several accounts', () => {
    const OTHER = '99990002';
    async function choosing() {
      mocks.liveAccounts.mockResolvedValue([OTHER, ACCOUNT]);
      await connect();
      const { login } = record(await request(app).get(PATH).expect(200)).body;
      return login as { state: string; choiceId: string };
    }
    const choose = (body: object) => request(app).post(`${PATH}/login/account`).send(body);

    it('waits for the owner to choose, and shows account endings only', async () => {
      const login = await choosing();
      expect(login).toEqual({
        state: 'choosing',
        choiceId: expect.any(String),
        accounts: [{ last4: '0002' }, { last4: '0001' }],
        expiresAt: '2026-12-14T02:10:00.000Z',
      });
      expect(tigerRow()).toBeUndefined();
      expect(mocks.revoke).not.toHaveBeenCalled();
      for (const text of seen) expect(text).not.toContain(OTHER);
    });

    it('saves the chosen account and checks the connection', async () => {
      const login = await choosing();
      const response = record(await choose({ choiceId: login.choiceId, index: 1 }).expect(200));
      await settle();
      expect(response.body).toMatchObject({ connected: true, accountIdLast4: '0001', login: null });
      expect(mocks.liveAccounts).toHaveBeenCalledTimes(1);
      expect(mocks.fetchSnapshot).toHaveBeenCalledWith({ accessToken: ACCESS, account: ACCOUNT });
      expect(mocks.revoke).not.toHaveBeenCalled();
      expect(record(await request(app).get(PATH).expect(200)).body.lastResult).toBe('ok');
    });

    it('refuses a bad choice and another user', async () => {
      const login = await choosing();
      record(await choose({ choiceId: login.choiceId, index: 2 }).expect(400));
      record(await choose({ choiceId: login.choiceId, index: -1 }).expect(400));
      record(await choose({ choiceId: 'not-a-uuid', index: 0 }).expect(400));
      record(await choose({ choiceId: login.choiceId, account: ACCOUNT }).expect(400));
      record(
        await choose({ choiceId: '7b0e7a36-5a0c-4c5e-9f0e-0c1f5b1b2a3d', index: 0 }).expect(409)
      );
      record(await choose({ choiceId: login.choiceId, index: 0 }).set(as(BOB)).expect(409));
      expect(tigerRow()).toBeUndefined();
      expect(tigerRow(BOB)).toBeUndefined();
    });

    it('revokes the tokens when the owner cancels the choice', async () => {
      const login = await choosing();
      record(await request(app).delete(`${PATH}/login`).expect(204));
      expect(mocks.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
      record(await choose({ choiceId: login.choiceId, index: 0 }).expect(409));
      expect(tigerRow()).toBeUndefined();
    });

    it('refuses a reconnect choice of another account, and keeps the saved one', async () => {
      await connect();
      const saved = { ...tigerRow()! };
      const login = await choosing();
      record(await choose({ choiceId: login.choiceId, index: 0 }).expect(200));
      expect(record(await request(app).get(PATH).expect(200)).body).toMatchObject({
        connected: true,
        accountIdLast4: '0001',
        login: { state: 'failed', reason: 'account-changed' },
      });
      expect(tigerRow()).toEqual(saved);
      expect(mocks.revoke).toHaveBeenCalledTimes(1);
    });

    it('answers a check with 409 while the choice waits', async () => {
      await connect();
      await choosing();
      record(await request(app).post(`${PATH}/test`).expect(409));
    });
  });

  it('refuses a reconnect that reads another account, and keeps the saved one', async () => {
    await connect();
    const saved = { ...tigerRow()! };
    mocks.liveAccounts.mockResolvedValue(['99990002']);
    await connect();
    expect(record(await request(app).get(PATH).expect(200)).body).toMatchObject({
      connected: true,
      accountIdLast4: '0001',
      login: { state: 'failed', reason: 'account-changed' },
    });
    expect(tigerRow()).toEqual(saved);
    expect(mocks.revoke).toHaveBeenCalledTimes(1);
  });

  it('reports why Tiger ended the login', async () => {
    mocks.pollToken.mockRejectedValue(new TigerOAuthError('denied', 'fixed', 409));
    await connect();
    expect(record(await request(app).get(PATH).expect(200)).body.login).toEqual({
      state: 'failed',
      reason: 'denied',
    });
  });

  it('answers a failed start with the fixed Tiger text', async () => {
    mocks.startLogin.mockRejectedValue(
      new TigerOAuthError('unavailable', 'FolioBuddy could not reach Tiger. Try again later.', 503)
    );
    const response = record(await request(app).post(`${PATH}/login`).expect(503));
    expect(response.body).toEqual({ error: 'FolioBuddy could not reach Tiger. Try again later.' });
  });

  it('answers an unexpected start error with fixed text and logs its class only', async () => {
    mocks.startLogin.mockRejectedValue(new Error(`boom ${DEVICE_CODE}`));
    const response = record(await request(app).post(`${PATH}/login`).expect(500));
    expect(response.body).toEqual({
      error: 'Broker connections are unavailable right now. Try again later.',
    });
    expect(mocks.logger.error).toHaveBeenCalledWith('Broker connection request failed', {
      name: 'Error',
    });
  });

  it('cancels a login, and revokes tokens that arrive afterwards', async () => {
    let approve!: (value: unknown) => void;
    mocks.pollToken.mockReturnValue(new Promise((resolve) => (approve = resolve)));
    record(await request(app).post(`${PATH}/login`).expect(202));
    await vi.waitFor(() => expect(mocks.pollToken).toHaveBeenCalled());
    await request(app).delete(`${PATH}/login`).expect(204);
    expect(record(await request(app).get(PATH).expect(200)).body.login).toBeNull();
    approve({ status: 'granted', grant: { accessToken: ACCESS, refreshToken: REFRESH } });
    await settle();
    expect(tigerRow()).toBeUndefined();
    expect(mocks.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
  });

  it('lets one user start one new login in the cooldown', async () => {
    mocks.pollToken.mockImplementation(heldPoll);
    record(await request(app).post(`${PATH}/login`).expect(202));
    await request(app).delete(`${PATH}/login`).expect(204);
    const response = record(await request(app).post(`${PATH}/login`).expect(429));
    expect(response.body.error).toMatch(/Wait a few seconds/);
    expect(mocks.startLogin).toHaveBeenCalledTimes(1);
    record(await request(app).post(`${PATH}/login`).set(as(BOB)).expect(202));
  });

  it('waits for a running check before a reconnect', async () => {
    await connect();
    let finish!: (value: unknown) => void;
    mocks.fetchSnapshot.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    record(await request(app).post(`${PATH}/test`).expect(202));
    const response = record(await request(app).post(`${PATH}/login`).expect(409));
    expect(response.body.error).toMatch(/Tiger check is running/);
    expect(mocks.startLogin).toHaveBeenCalledTimes(1);
    finish(snapshot());
  });
});

describe('check', () => {
  it('needs a connection', async () => {
    const response = record(await request(app).post(`${PATH}/test`).expect(404));
    expect(response.body).toEqual({ error: 'Connect Tiger first.' });
  });

  it('queues one read and records a fixed result code', async () => {
    await connect();
    mocks.fetchSnapshot.mockRejectedValueOnce(new TigerOAuthError('unsupported', 'fixed', 422));
    const response = record(await request(app).post(`${PATH}/test`).expect(202));
    expect(response.body).toMatchObject({ connected: true, testing: true });
    await settle();
    expect(record(await request(app).get(PATH).expect(200)).body).toMatchObject({
      lastResult: 'unsupported',
      testing: false,
    });
  });

  it('waits for a login in progress', async () => {
    await connect();
    mocks.pollToken.mockImplementation(heldPoll);
    record(await request(app).post(`${PATH}/login`).expect(202));
    const response = record(await request(app).post(`${PATH}/test`).expect(409));
    expect(response.body.error).toMatch(/login is waiting for approval/);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('lets one user queue one check in the cooldown', async () => {
    await connect();
    record(await request(app).post(`${PATH}/test`).expect(202));
    await settle();
    const response = record(await request(app).post(`${PATH}/test`).expect(429));
    expect(response.body.error).toMatch(/checked a moment ago/);
    // The check after the login, and the one manual check.
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('checks only the caller’s own connection', async () => {
    await connect();
    record(await request(app).post(`${PATH}/test`).set(as(BOB)).expect(404));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('disconnect', () => {
  it('deletes the credential and revokes it at Tiger', async () => {
    await connect();
    await connect(BOB);
    const response = record(await request(app).delete(PATH).expect(200));
    expect(response.body).toEqual({ revoked: true });
    expect(mocks.revoke).toHaveBeenCalledWith(CLIENT, REFRESH);
    expect(tigerRow()).toBeUndefined();
    expect(tigerRow(BOB)).toBeDefined();
    expect(mocks.autoSync.deleteAutoSyncs).toHaveBeenCalledWith(ALICE, 'tiger-oauth');
    expect(record(await request(app).get(PATH).expect(200)).body.connected).toBe(false);
  });

  it('still deletes when Tiger does not confirm the revocation', async () => {
    await connect();
    mocks.revoke.mockResolvedValue(false);
    expect(record(await request(app).delete(PATH).expect(200)).body).toEqual({ revoked: false });
    expect(tigerRow()).toBeUndefined();
  });

  it('also stops a login in progress', async () => {
    mocks.pollToken.mockImplementation(heldPoll);
    record(await request(app).post(`${PATH}/login`).expect(202));
    expect(record(await request(app).delete(PATH).expect(200)).body).toEqual({ revoked: false });
    expect(record(await request(app).get(PATH).expect(200)).body.login).toBeNull();
  });
});

describe('admin restriction', () => {
  const CAROL = 'user-carol';

  it('tells a user who is not an admin that connecting is not open to them', async () => {
    const response = record(await request(app).get(PATH).set(as(CAROL)).expect(200));
    expect(response.body).toMatchObject({ available: true, connected: false, canConnect: false });
  });

  it('refuses a login from a user who is not an admin, and asks Tiger for nothing', async () => {
    const response = record(await request(app).post(`${PATH}/login`).set(as(CAROL)).expect(403));
    expect(response.body.error).toMatch(/limited to the FolioBuddy owner/);
    expect(mocks.startLogin).not.toHaveBeenCalled();
    expect(tigerRow(CAROL)).toBeUndefined();
  });

  it('refuses an account choice from a user who is not an admin', async () => {
    record(
      await request(app)
        .post(`${PATH}/login/account`)
        .set(as(CAROL))
        .send({ choiceId: '8c5f0c5e-3f0b-4d0a-9d0b-1f2e3d4c5b6a', index: 0 })
        .expect(403)
    );
  });

  it('refuses everyone when no admin is configured', async () => {
    delete process.env.ADMIN_USER_IDS;
    record(await request(app).post(`${PATH}/login`).expect(403));
    expect(mocks.startLogin).not.toHaveBeenCalled();
  });

  it('lets the owner reconnect', async () => {
    await connect();
    await connect();
    expect(tigerRow()).toBeDefined();
    expect(mocks.startLogin).toHaveBeenCalledTimes(2);
  });

  it('still lets a user who is not an admin cancel a login and disconnect', async () => {
    record(await request(app).delete(`${PATH}/login`).set(as(CAROL)).expect(204));
    record(await request(app).delete(PATH).set(as(CAROL)).expect(200));
  });
});
