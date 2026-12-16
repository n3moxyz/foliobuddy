// The Sync Tiger routes: who may call them, what they accept and what they answer.
// The service behind them has its own tests (tigerSync.test.ts).
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../middleware/errorHandler.js';

const mocks = vi.hoisted(() => ({
  autoSync: { deleteAutoSyncs: vi.fn(), markAutoSyncReviewed: vi.fn(), latestAutoSyncs: vi.fn() },
  status: vi.fn(),
  loginStatus: vi.fn(),
  loginStarting: vi.fn(),
  queueHas: vi.fn(),
  sync: {
    applyTigerSync: vi.fn(),
    clearTigerSync: vi.fn(),
    restoreTigerSync: vi.fn(),
    startTigerSyncPreview: vi.fn(),
    tigerCashPosition: vi.fn(),
    tigerSyncReading: vi.fn(),
    tigerSyncRuns: vi.fn(),
    tigerSyncStatus: vi.fn(),
  },
  disconnect: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../lib/logger.js', () => ({ logger: mocks.logger }));
vi.mock('../../services/brokers/autoSyncRecord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/autoSyncRecord.js')>()),
  ...mocks.autoSync,
}));
vi.mock('../../services/brokers/credentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/credentialStore.js')>()),
  tigerCredentialStatus: mocks.status,
}));
vi.mock('../../services/brokers/tigerSync.js', () => mocks.sync);
vi.mock('../../services/brokers/flexJobQueue.js', () => ({
  flexJobQueue: { has: () => false, enqueue: vi.fn() },
  tigerJobQueue: { has: mocks.queueHas, enqueue: vi.fn() },
}));
vi.mock('../../services/brokers/tigerConnection.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/brokers/tigerConnection.js')>();
  return {
    ...real,
    disconnectTiger: mocks.disconnect,
    tigerLogins: {
      status: mocks.loginStatus,
      isStarting: mocks.loginStarting,
      start: vi.fn(),
      cancel: vi.fn(),
      choose: vi.fn(),
    },
  };
});

const { default: brokersRouter, brokersErrorHandler } = await import('../../routes/brokers.js');
const { errorHandler } = await import('../../middleware/errorHandler.js');
const { resetTigerCheckCooldown } = await import('../../services/brokers/tigerConnection.js');

const OWNER = 'user-owner';
const GUEST = 'user-guest';
const PATH = '/api/v1/brokers/tiger';
const STATE = 'a'.repeat(64);
const READ_AT = new Date('2026-12-15T13:00:00.000Z');

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.userId = req.header('x-test-user') ?? OWNER;
  next();
});
app.use('/api/v1/brokers', brokersRouter);
app.use('/api/v1/brokers', brokersErrorHandler);
app.use(errorHandler);
const as = (userId: string) => ({ 'x-test-user': userId });

beforeEach(() => {
  vi.clearAllMocks();
  resetTigerCheckCooldown();
  process.env.BROKER_TOKEN_KEY = randomBytes(32).toString('base64');
  process.env.TIGER_OAUTH_CLIENT_ID = 'fake-client-id-0001';
  process.env.ADMIN_USER_IDS = OWNER;
  mocks.status.mockResolvedValue({ connector: 'tiger-oauth', accountIdLast4: '0001' });
  mocks.loginStatus.mockReturnValue(null);
  mocks.loginStarting.mockReturnValue(false);
  mocks.queueHas.mockReturnValue(false);
  mocks.sync.tigerSyncReading.mockReturnValue(false);
  mocks.sync.tigerSyncStatus.mockReturnValue({ state: 'reading' });
  mocks.sync.startTigerSyncPreview.mockReturnValue('queued');
  mocks.sync.tigerCashPosition.mockResolvedValue({ id: 'cash-1' });
  mocks.sync.applyTigerSync.mockResolvedValue({
    applied: true,
    verified: true,
    runId: 'run-1',
    readAt: READ_AT,
  });
  mocks.sync.restoreTigerSync.mockResolvedValue({ applied: false, runId: 'run-1', review: [] });
  mocks.sync.tigerSyncRuns.mockResolvedValue([{ id: 'run-1', kind: 'sync' }]);
  mocks.disconnect.mockResolvedValue({ deleted: true, revoked: true });
});
afterAll(() => {
  for (const name of ['BROKER_TOKEN_KEY', 'TIGER_OAUTH_CLIENT_ID', 'ADMIN_USER_IDS'])
    delete process.env[name];
});

describe('preview', () => {
  it('queues one Tiger read for the owner and answers 202 with the status, uncached', async () => {
    const response = await request(app).post(`${PATH}/sync/preview`).send({}).expect(202);
    expect(response.body).toEqual({ state: 'reading' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(mocks.sync.startTigerSyncPreview).toHaveBeenCalledTimes(1);
    expect(mocks.sync.startTigerSyncPreview.mock.calls[0][0]).toBe(OWNER);
  });

  it('refuses a user who is not an admin before anything else', async () => {
    const response = await request(app)
      .post(`${PATH}/sync/preview`)
      .set(as(GUEST))
      .send({})
      .expect(403);
    expect(response.body.error).toMatch(/limited to the FolioBuddy owner/);
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
  });

  it('accepts no fields', async () => {
    await request(app).post(`${PATH}/sync/preview`).send({ cashPositionId: 'x' }).expect(400);
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
  });

  it('answers 404 without a saved connection', async () => {
    mocks.status.mockResolvedValue(null);
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(404);
  });

  it('answers 409 while a login start is still in flight', async () => {
    mocks.loginStarting.mockReturnValue(true);
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(409);
    await request(app).post(`${PATH}/sync/apply`).send({ previewState: STATE }).expect(409);
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
    expect(mocks.sync.applyTigerSync).not.toHaveBeenCalled();
  });

  it.each(['pending', 'choosing'])('answers 409 while a login is %s', async (state) => {
    mocks.loginStatus.mockReturnValue({ state });
    const response = await request(app).post(`${PATH}/sync/preview`).send({}).expect(409);
    expect(response.body.error).toMatch(/login is waiting/);
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
  });

  it('answers 409 while a check runs', async () => {
    mocks.queueHas.mockReturnValue(true);
    const response = await request(app).post(`${PATH}/sync/preview`).send({}).expect(409);
    expect(response.body.error).toMatch(/check is running/);
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
  });

  it('answers the read already running without starting another', async () => {
    mocks.sync.tigerSyncReading.mockReturnValue(true);
    mocks.queueHas.mockReturnValue(true);
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(202);
    expect(mocks.sync.startTigerSyncPreview).not.toHaveBeenCalled();
  });

  it('shares the check cooldown: a second read within half a minute gets 429', async () => {
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(202);
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(429);
    expect(mocks.sync.startTigerSyncPreview).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when the queue is full', async () => {
    mocks.sync.startTigerSyncPreview.mockReturnValue('full');
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(503);
  });

  it('is off without the encryption key', async () => {
    delete process.env.BROKER_TOKEN_KEY;
    await request(app).post(`${PATH}/sync/preview`).send({}).expect(503);
    await request(app).get(`${PATH}/sync`).expect(503);
  });
});

describe('apply', () => {
  it('saves the reviewed preview for the owner', async () => {
    const response = await request(app)
      .post(`${PATH}/sync/apply`)
      .send({ previewState: STATE })
      .expect(200);
    expect(response.body).toEqual({ applied: true, verified: true, runId: 'run-1' });
    expect(mocks.sync.applyTigerSync).toHaveBeenCalledWith(OWNER, STATE);
    // A saved review ends the automatic reviews of runs that started before its read.
    expect(mocks.autoSync.markAutoSyncReviewed).toHaveBeenCalledWith(OWNER, 'tiger-oauth', READ_AT);
  });

  it.each([
    ['no state', {}],
    ['a malformed state', { previewState: 'nope' }],
    ['an extra field', { previewState: STATE, snapshot: {} }],
    ['a cash position', { previewState: STATE, cashPositionId: 'other' }],
  ])('refuses %s', async (_label, body) => {
    await request(app).post(`${PATH}/sync/apply`).send(body).expect(400);
    expect(mocks.sync.applyTigerSync).not.toHaveBeenCalled();
  });

  it('refuses a user who is not an admin', async () => {
    await request(app)
      .post(`${PATH}/sync/apply`)
      .set(as(GUEST))
      .send({ previewState: STATE })
      .expect(403);
    expect(mocks.sync.applyTigerSync).not.toHaveBeenCalled();
  });

  it('answers 409 while a login waits', async () => {
    mocks.loginStatus.mockReturnValue({ state: 'pending' });
    await request(app).post(`${PATH}/sync/apply`).send({ previewState: STATE }).expect(409);
    expect(mocks.sync.applyTigerSync).not.toHaveBeenCalled();
  });

  it('passes a refusal on as fixed text, and hides an unexpected error', async () => {
    mocks.sync.applyTigerSync.mockRejectedValueOnce(
      new AppError('This Tiger preview has expired. Sync again.', 409)
    );
    const refused = await request(app)
      .post(`${PATH}/sync/apply`)
      .send({ previewState: STATE })
      .expect(409);
    expect(refused.body).toEqual({ error: 'This Tiger preview has expired. Sync again.' });
    mocks.sync.applyTigerSync.mockRejectedValueOnce(new Error('database detail canary'));
    const failed = await request(app)
      .post(`${PATH}/sync/apply`)
      .send({ previewState: STATE })
      .expect(500);
    expect(failed.text).not.toContain('canary');
    expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('canary');
  });
});

describe('status, cancel, cash record, runs and restore', () => {
  it('answers each user with their own sync status', async () => {
    await request(app).get(`${PATH}/sync`).set(as(GUEST)).expect(200);
    expect(mocks.sync.tigerSyncStatus).toHaveBeenCalledWith(GUEST);
  });

  it('cancels the caller’s own read or preview', async () => {
    await request(app).delete(`${PATH}/sync`).expect(204);
    expect(mocks.sync.clearTigerSync).toHaveBeenCalledWith(OWNER);
  });

  it('finds or creates the Tiger cash record for the owner only', async () => {
    const response = await request(app).post(`${PATH}/cash-position`).send({}).expect(200);
    expect(response.body).toEqual({ id: 'cash-1' });
    await request(app).post(`${PATH}/cash-position`).set(as(GUEST)).send({}).expect(403);
    await request(app).post(`${PATH}/cash-position`).send({ userId: GUEST }).expect(400);
    expect(mocks.sync.tigerCashPosition).toHaveBeenCalledTimes(1);
    expect(mocks.sync.tigerCashPosition).toHaveBeenCalledWith(OWNER);
  });

  it('lists the caller’s Tiger runs', async () => {
    const response = await request(app).get(`${PATH}/sync/runs`).expect(200);
    expect(response.body).toEqual({ runs: [{ id: 'run-1', kind: 'sync' }] });
    expect(mocks.sync.tigerSyncRuns).toHaveBeenCalledWith(OWNER);
  });

  it('restores a checkpoint by id for the caller, preview or apply', async () => {
    await request(app)
      .post(`${PATH}/sync/restore`)
      .send({ action: 'preview', runId: 'run-1' })
      .expect(200);
    expect(mocks.sync.restoreTigerSync).toHaveBeenLastCalledWith(OWNER, 'run-1', false);
    await request(app)
      .post(`${PATH}/sync/restore`)
      .send({ action: 'apply', runId: 'run-1' })
      .expect(200);
    expect(mocks.sync.restoreTigerSync).toHaveBeenLastCalledWith(OWNER, 'run-1', true);
  });

  it.each([
    ['no run', { action: 'apply' }],
    ['an unknown action', { action: 'delete', runId: 'run-1' }],
    ['a backup in the body', { action: 'apply', runId: 'run-1', before: [] }],
  ])('refuses a restore with %s', async (_label, body) => {
    await request(app).post(`${PATH}/sync/restore`).send(body).expect(400);
    expect(mocks.sync.restoreTigerSync).not.toHaveBeenCalled();
  });

  it('drops a held preview when Tiger is disconnected', async () => {
    await request(app).delete(PATH).expect(200);
    expect(mocks.sync.clearTigerSync).toHaveBeenCalledWith(OWNER);
    expect(mocks.sync.clearTigerSync.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.disconnect.mock.invocationCallOrder[0]
    );
  });
});
