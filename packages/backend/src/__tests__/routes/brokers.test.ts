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
  fetchSnapshot: vi.fn(),
  captureException: vi.fn(),
  syncRuns: vi.fn(),
  comparisons: vi.fn(),
  deleteComparisons: vi.fn(),
  saveStatementCosts: vi.fn(),
  deleteStatementCosts: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../lib/prisma.js', () => ({
  prisma: {
    get brokerCredential() {
      return table.current!.delegate;
    },
    ibkrSyncRun: { findMany: mocks.syncRuns },
    brokerComparison: { findMany: mocks.comparisons, deleteMany: mocks.deleteComparisons },
  },
}));
vi.mock('../../lib/logger.js', () => ({ logger: mocks.logger }));
vi.mock('../../services/brokers/autoSyncRecord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/autoSyncRecord.js')>()),
  ...mocks.autoSync,
}));
vi.mock('../../services/brokers/statementCosts.js', () => ({
  saveStatementCosts: mocks.saveStatementCosts,
  deleteStatementCosts: mocks.deleteStatementCosts,
}));
vi.mock('../../lib/sentry.js', () => ({
  Sentry: { captureException: mocks.captureException },
  initSentry: vi.fn(),
}));
vi.mock('../../services/brokers/ibkrFlex.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/ibkrFlex.js')>()),
  ibkrFlexConnector: { source: 'ibkr-flex', fetchSnapshot: mocks.fetchSnapshot },
}));

const { default: brokersRouter, brokersErrorHandler } = await import('../../routes/brokers.js');
const { errorHandler } = await import('../../middleware/errorHandler.js');
const { flexJobQueue } = await import('../../services/brokers/flexJobQueue.js');
const { IbkrFlexError } = await import('../../services/brokers/ibkrFlex.js');

// Fictional credential. The token is distinctive, so a leak anywhere is easy to find.
const TOKEN = 'faketoken1234567890abcdef';
const OTHER_TOKEN = 'othertoken0987654321zyxw';
const QUERY = '1234567';
const PATH = '/api/v1/brokers/ibkr-flex';
const ALICE = 'user-alice';
const BOB = 'user-bob';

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
const save = (userId = ALICE, token = TOKEN, expiresOn = '2027-03-01') =>
  request(app).put(PATH).set(as(userId)).send({ token, queryId: QUERY, expiresOn });

function snapshot(accountRef = '0000') {
  return {
    version: 1,
    source: 'ibkr-flex',
    storageLocation: 'IBKR',
    readStartedAt: '2026-12-01T04:59:59.000Z',
    asOf: '2026-12-01T04:59:59.000Z',
    holdings: [],
    cash: { baseCurrency: 'USD', baseCash: 0, baseToUsd: 1, netCashUsd: 0, balances: [] },
    executions: [],
    accountRef,
  };
}

const seen: string[] = [];
function expectNoToken() {
  const logged = inspect(
    Object.values(mocks.logger).map((fn) => fn.mock.calls),
    { depth: 8 }
  );
  for (const text of [...seen, logged])
    for (const secret of [TOKEN, OTHER_TOKEN]) expect(text).not.toContain(secret.slice(0, -4)); // nothing beyond the last 4
  expect(mocks.captureException).not.toHaveBeenCalled();
}
const record = <T extends { text: string }>(response: T) => (seen.push(response.text), response);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T08:00:00.000Z'));
  table.current = brokerCredentialTable();
  process.env.BROKER_TOKEN_KEY = randomBytes(32).toString('base64');
  mocks.fetchSnapshot.mockResolvedValue(snapshot());
  mocks.syncRuns.mockResolvedValue([]);
  mocks.comparisons.mockResolvedValue([]);
  mocks.deleteComparisons.mockResolvedValue({ count: 0 });
  mocks.saveStatementCosts.mockResolvedValue('saved');
  mocks.deleteStatementCosts.mockResolvedValue(undefined);
  seen.length = 0;
});
afterEach(async () => {
  await flexJobQueue.idle();
  expectNoToken();
  vi.useRealTimers();
});
afterAll(() => {
  delete process.env.BROKER_TOKEN_KEY;
});

describe('save', () => {
  it('stores only ciphertext and returns status without the token', async () => {
    const response = record(await save().expect(200));
    expect(response.body).toEqual({
      available: true,
      connected: true,
      connector: 'ibkr-flex',
      tokenLast4: 'cdef',
      accountIdLast4: null,
      expiresOn: '2027-03-01',
      lastResult: null,
      lastResultAt: null,
      testing: false,
    });
    expect(response.headers['cache-control']).toBe('no-store');
    const row = table.current!.row(ALICE)!;
    expect(row).toMatchObject({ queryId: QUERY, tokenLast4: 'cdef', keyVersion: 1 });
    expect(row.iv).toHaveLength(12);
    expect(row.ciphertext.toString('latin1')).not.toContain(TOKEN);
    expect(inspect(row)).not.toContain(TOKEN);
  });

  it('replaces the token, resets the result and keeps the bound account', async () => {
    await save();
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    const firstIv = table.current!.row(ALICE)!.iv;
    const response = record(await save(ALICE, OTHER_TOKEN).expect(200));
    expect(response.body).toMatchObject({
      tokenLast4: 'zyxw',
      accountIdLast4: '0000',
      lastResult: null,
    });
    expect(table.current!.row(ALICE)!.iv.equals(firstIv)).toBe(false);
  });

  it.each([
    ['a token with symbols', { token: `${TOKEN}&q=1` }, 'Paste the Flex token from IBKR'],
    ['a short token', { token: 'abc123' }, 'Paste the Flex token from IBKR'],
    ['a missing token', { token: undefined }, 'Paste the Flex token from IBKR'],
    ['a query ID with letters', { queryId: '12a' }, 'Enter the Flex query ID'],
    ['an impossible date', { expiresOn: '2027-02-30' }, 'Enter the token expiry date'],
    ['a date-time', { expiresOn: '2027-03-01T00:00:00Z' }, 'Enter the token expiry date'],
    ['a past expiry', { expiresOn: '2026-12-01' }, 'already expired'],
    ['an expiry over a year away', { expiresOn: '2028-01-01' }, 'at most one year'],
    ['an extra field', { userId: BOB }, 'Send only the Flex token'],
  ])('refuses %s with fixed text', async (_label, change, message) => {
    const body = { token: TOKEN, queryId: QUERY, expiresOn: '2027-03-01', ...change };
    const response = record(await request(app).put(PATH).send(body).expect(400));
    expect(response.body.error).toContain(message);
    expect(table.current!.row(ALICE)).toBeUndefined();
  });

  it('answers malformed JSON with fixed text and never logs the body', async () => {
    const response = record(
      await request(app)
        .put(PATH)
        .set('Content-Type', 'application/json')
        .send(`{"token":"${TOKEN}","queryId":`)
        .expect(400)
    );
    expect(response.body).toEqual({ error: 'FolioBuddy could not read this request.' });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });
});

describe('status and disconnect', () => {
  it('reports not connected before a save', async () => {
    const response = record(await request(app).get(PATH).expect(200));
    expect(response.body).toEqual({
      available: true,
      connector: 'ibkr-flex',
      connected: false,
      testing: false,
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('selects status columns only, never the ciphertext or IV', async () => {
    await save();
    const response = record(await request(app).get(PATH).expect(200));
    expect(Object.keys(response.body)).not.toEqual(expect.arrayContaining(['ciphertext']));
    expect(response.body).not.toHaveProperty('iv');
    expect(response.body).not.toHaveProperty('queryId');
    for (const [{ select }] of table.current!.delegate.findUnique.mock.calls)
      expect(select).toEqual({
        tokenLast4: true,
        accountIdLast4: true,
        expiresAt: true,
        lastResult: true,
        lastResultAt: true,
      });
  });

  it('deletes the row, its comparisons and its statement costs on disconnect', async () => {
    await save();
    await request(app).delete(PATH).expect(204);
    expect(table.current!.row(ALICE)).toBeUndefined();
    expect(mocks.deleteComparisons).toHaveBeenCalledWith({
      where: { userId: ALICE, connector: 'ibkr-flex' },
    });
    expect(mocks.deleteStatementCosts).toHaveBeenCalledWith(ALICE);
    expect(mocks.autoSync.deleteAutoSyncs).toHaveBeenCalledWith(ALICE, 'ibkr-flex');
    expect(record(await request(app).get(PATH)).body.connected).toBe(false);
  });
});

describe('ownership', () => {
  it('never shows, tests or deletes another user’s credential', async () => {
    await save(ALICE);
    expect(record(await request(app).get(PATH).set(as(BOB))).body.connected).toBe(false);
    record(await request(app).post(`${PATH}/test`).set(as(BOB)).expect(404));
    await request(app).delete(PATH).set(as(BOB)).expect(204);
    expect(table.current!.row(ALICE)).toBeDefined();
    expect(mocks.deleteStatementCosts).not.toHaveBeenCalledWith(ALICE);
    expect(mocks.fetchSnapshot).not.toHaveBeenCalled();
  });

  it('keeps two users’ credentials apart', async () => {
    await save(ALICE, TOKEN);
    await save(BOB, OTHER_TOKEN);
    expect(record(await request(app).get(PATH).set(as(ALICE))).body.tokenLast4).toBe('cdef');
    expect(record(await request(app).get(PATH).set(as(BOB))).body.tokenLast4).toBe('zyxw');
  });
});

describe('test connection', () => {
  it('fetches in the background with the decrypted token and binds the account', async () => {
    await save();
    const queued = record(await request(app).post(`${PATH}/test`).expect(202));
    expect(queued.body).toMatchObject({ testing: true, lastResult: null });
    await flexJobQueue.idle();
    expect(mocks.fetchSnapshot).toHaveBeenCalledWith({ token: TOKEN, queryId: QUERY });
    const status = record(await request(app).get(PATH)).body;
    expect(status).toMatchObject({
      lastResult: 'ok',
      lastResultAt: '2026-12-02T08:00:00.000Z',
      accountIdLast4: '0000',
      testing: false,
    });
  });

  it('saves statement costs and looks for a Codex sync after a successful check only', async () => {
    await save();
    mocks.fetchSnapshot.mockRejectedValueOnce(new IbkrFlexError('token-expired', 'expired', 409));
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    expect(mocks.syncRuns).not.toHaveBeenCalled();
    expect(mocks.saveStatementCosts).not.toHaveBeenCalled();
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    expect(mocks.saveStatementCosts).toHaveBeenCalledWith(
      ALICE,
      expect.objectContaining({ source: 'ibkr-flex', accountRef: '0000' }),
      table.current!.row(ALICE)!.createdAt
    );
    expect(mocks.logger.info).toHaveBeenCalledWith('IBKR Flex statement costs', {
      result: 'saved',
    });
    expect(mocks.syncRuns).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: ALICE, kind: 'sync' }) })
    );
    // No sync close enough: nothing is stored, and nothing fails.
    expect(mocks.logger.info).toHaveBeenCalledWith('IBKR Flex comparison', {
      result: 'no-recent-sync',
    });
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('refuses a report from another account once one is stored', async () => {
    await save();
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    mocks.fetchSnapshot.mockResolvedValue(snapshot('9999'));
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    expect(record(await request(app).get(PATH)).body).toMatchObject({
      lastResult: 'account-changed',
      accountIdLast4: '0000',
    });
  });

  it('records the connector failure reason, never its text', async () => {
    await save();
    mocks.fetchSnapshot.mockRejectedValue(
      new IbkrFlexError('token-expired', `The token ${TOKEN} has expired`, 409)
    );
    await request(app).post(`${PATH}/test`).expect(202);
    await flexJobQueue.idle();
    expect(record(await request(app).get(PATH)).body.lastResult).toBe('token-expired');
  });

  it('runs one fetch per user at a time', async () => {
    await save();
    let finish!: () => void;
    mocks.fetchSnapshot.mockReturnValue(
      new Promise((resolve) => (finish = () => resolve(snapshot())))
    );
    await request(app).post(`${PATH}/test`).expect(202);
    await vi.waitFor(() => expect(mocks.fetchSnapshot).toHaveBeenCalledTimes(1));
    expect(record(await request(app).get(PATH)).body.testing).toBe(true);
    await request(app).post(`${PATH}/test`).expect(202);
    finish();
    await flexJobQueue.idle();
    expect(mocks.fetchSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('comparisons', () => {
  it("lists only the signed-in user's comparisons, uncached", async () => {
    const stored = {
      id: 'cmp-1',
      flexAsOf: new Date('2026-12-02T04:59:59.000Z'),
      codexAsOf: new Date('2026-12-01T22:00:00.000Z'),
      result: 'match',
      details: { version: 1, result: 'match' },
      createdAt: new Date('2026-12-02T12:01:00.000Z'),
    };
    mocks.comparisons.mockResolvedValue([stored]);
    const response = record(await request(app).get(`${PATH}/comparisons`).set(as(BOB)).expect(200));
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      comparisons: [
        {
          id: 'cmp-1',
          flexAsOf: '2026-12-02T04:59:59.000Z',
          codexAsOf: '2026-12-01T22:00:00.000Z',
          result: 'match',
          details: { version: 1, result: 'match' },
          createdAt: '2026-12-02T12:01:00.000Z',
        },
      ],
    });
    expect(mocks.comparisons).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: BOB, connector: 'ibkr-flex' } })
    );
  });

  it('answers an empty list when broker connections are off', async () => {
    delete process.env.BROKER_TOKEN_KEY;
    expect(record(await request(app).get(`${PATH}/comparisons`).expect(200)).body).toEqual({
      comparisons: [],
    });
    expect(mocks.comparisons).not.toHaveBeenCalled();
  });
});

describe('without a usable BROKER_TOKEN_KEY', () => {
  it.each([
    ['missing', undefined],
    ['malformed', 'not-a-key'],
  ])(
    'turns the feature off when the key is %s, without touching the table',
    async (_label, key) => {
      if (key === undefined) delete process.env.BROKER_TOKEN_KEY;
      else process.env.BROKER_TOKEN_KEY = key;
      expect(record(await request(app).get(PATH).expect(200)).body).toEqual({
        available: false,
        connector: 'ibkr-flex',
      });
      for (const call of [save(), request(app).delete(PATH), request(app).post(`${PATH}/test`)]) {
        const response = record(await call.expect(503));
        expect(response.body).toEqual({
          error: 'Broker connections are not available on this server.',
        });
      }
      expect(table.current!.calls()).toBe(0);
    }
  );
});
