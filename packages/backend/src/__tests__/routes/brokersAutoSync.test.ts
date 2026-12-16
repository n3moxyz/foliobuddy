// The automatic sync status, the review dismissal and the IBKR review routes: who may call
// them, what they accept and what they answer. The services have their own tests.
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../middleware/errorHandler.js';

const mocks = vi.hoisted(() => ({
  flexStatus: vi.fn(),
  record: {
    latestAutoSyncs: vi.fn(),
    markAutoSyncReviewed: vi.fn(),
    deleteAutoSyncs: vi.fn(),
  },
  flex: {
    applyIbkrFlexSync: vi.fn(),
    clearIbkrFlexSync: vi.fn(),
    ibkrFlexSyncReading: vi.fn(),
    ibkrFlexSyncStatus: vi.fn(),
    startIbkrFlexSyncPreview: vi.fn(),
  },
  clearTiger: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../lib/logger.js', () => ({ logger: mocks.logger }));
vi.mock('../../services/brokers/credentialStore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/credentialStore.js')>()),
  ibkrFlexCredentialStatus: mocks.flexStatus,
}));
vi.mock('../../services/brokers/autoSyncRecord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/autoSyncRecord.js')>()),
  ...mocks.record,
}));
vi.mock('../../services/brokers/ibkrFlexSync.js', () => mocks.flex);
vi.mock('../../services/brokers/tigerSync.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/brokers/tigerSync.js')>()),
  clearTigerSync: mocks.clearTiger,
}));

const { default: brokersRouter, brokersErrorHandler } = await import('../../routes/brokers.js');
const { errorHandler } = await import('../../middleware/errorHandler.js');

const ALICE = 'user-alice';
const STATE = 'b'.repeat(64);
const READ_AT = new Date('2026-12-15T13:00:00.000Z');
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.userId = req.header('x-test-user') ?? ALICE;
  next();
});
app.use('/api/v1/brokers', brokersRouter);
app.use('/api/v1/brokers', brokersErrorHandler);
app.use(errorHandler);
const BASE = '/api/v1/brokers';

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BROKER_TOKEN_KEY = randomBytes(32).toString('base64');
  mocks.flexStatus.mockResolvedValue({ connector: 'ibkr-flex', accountIdLast4: '0001' });
  mocks.record.latestAutoSyncs.mockResolvedValue({ 'ibkr-flex': null, 'tiger-oauth': null });
  mocks.flex.ibkrFlexSyncStatus.mockReturnValue({ state: 'reading' });
  mocks.flex.startIbkrFlexSyncPreview.mockReturnValue('queued');
  mocks.flex.applyIbkrFlexSync.mockResolvedValue({
    applied: true,
    verified: true,
    runId: 'run-9',
    readAt: READ_AT,
  });
});
afterAll(() => {
  delete process.env.BROKER_TOKEN_KEY;
});

describe('GET /sync/status', () => {
  it('answers the user’s own last automatic runs, never stored for no-store', async () => {
    const run = { result: 'needs-review', reason: 'new-link', needsReview: true };
    mocks.record.latestAutoSyncs.mockResolvedValue({ 'ibkr-flex': run, 'tiger-oauth': null });
    const response = await request(app).get(`${BASE}/sync/status`).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      available: true,
      connectors: { 'ibkr-flex': run, 'tiger-oauth': null },
    });
    expect(mocks.record.latestAutoSyncs).toHaveBeenCalledWith(ALICE);
  });

  it('answers unavailable when broker connections are off', async () => {
    delete process.env.BROKER_TOKEN_KEY;
    await request(app).get(`${BASE}/sync/status`).expect(200, { available: false });
    expect(mocks.record.latestAutoSyncs).not.toHaveBeenCalled();
  });
});

describe('POST /sync/dismiss', () => {
  it.each([
    ['ibkr-flex', mocks.flex.clearIbkrFlexSync],
    ['tiger-oauth', mocks.clearTiger],
  ])('dismisses the %s review and drops its preview', async (connector, clear) => {
    await request(app).post(`${BASE}/sync/dismiss`).send({ connector }).expect(204);
    expect(mocks.record.markAutoSyncReviewed).toHaveBeenCalledWith(ALICE, connector);
    expect(clear).toHaveBeenCalledWith(ALICE);
  });

  it.each([
    ['no connector', {}],
    ['an unknown connector', { connector: 'other' }],
    ['an extra field', { connector: 'ibkr-flex', userId: 'user-bob' }],
  ])('refuses %s', async (_label, body) => {
    const response = await request(app).post(`${BASE}/sync/dismiss`).send(body).expect(400);
    expect(response.body.error).toBe('Name the broker connection whose review to dismiss.');
    expect(mocks.record.markAutoSyncReviewed).not.toHaveBeenCalled();
  });
});

describe('the IBKR review', () => {
  it('queues one Flex read and answers 202 with the status', async () => {
    const response = await request(app).post(`${BASE}/ibkr-flex/sync/preview`).expect(202);
    expect(response.body).toEqual({ state: 'reading' });
    expect(mocks.flex.startIbkrFlexSyncPreview).toHaveBeenCalledWith(ALICE, expect.anything());
  });

  it('needs a saved Flex token', async () => {
    mocks.flexStatus.mockResolvedValue(null);
    await request(app).post(`${BASE}/ibkr-flex/sync/preview`).expect(404);
    expect(mocks.flex.startIbkrFlexSyncPreview).not.toHaveBeenCalled();
  });

  it.each([
    ['cooldown', 429],
    ['busy', 409],
    ['full', 503],
  ])('answers %s with %i', async (outcome, status) => {
    mocks.flex.startIbkrFlexSyncPreview.mockReturnValue(outcome);
    await request(app).post(`${BASE}/ibkr-flex/sync/preview`).expect(status);
  });

  it('takes no fields on preview', async () => {
    await request(app).post(`${BASE}/ibkr-flex/sync/preview`).send({ force: true }).expect(400);
  });

  it('saves the reviewed preview and ends the waiting automatic review', async () => {
    const response = await request(app)
      .post(`${BASE}/ibkr-flex/sync/apply`)
      .send({ previewState: STATE })
      .expect(200);
    // The read time ends only the reviews it covers, and stays out of the reply.
    expect(response.body).toEqual({ applied: true, verified: true, runId: 'run-9' });
    expect(mocks.flex.applyIbkrFlexSync).toHaveBeenCalledWith(ALICE, STATE);
    expect(mocks.record.markAutoSyncReviewed).toHaveBeenCalledWith(ALICE, 'ibkr-flex', READ_AT);
  });

  it('keeps the review waiting when the save is refused', async () => {
    mocks.flex.applyIbkrFlexSync.mockRejectedValue(
      new AppError('This IBKR preview has expired. Review again.', 409)
    );
    const response = await request(app)
      .post(`${BASE}/ibkr-flex/sync/apply`)
      .send({ previewState: STATE })
      .expect(409);
    expect(response.body.error).toBe('This IBKR preview has expired. Review again.');
    expect(mocks.record.markAutoSyncReviewed).not.toHaveBeenCalled();
  });

  it.each([
    ['no state', {}],
    ['a short state', { previewState: 'abc' }],
    ['an extra field', { previewState: STATE, snapshot: {} }],
  ])('refuses an apply with %s', async (_label, body) => {
    await request(app).post(`${BASE}/ibkr-flex/sync/apply`).send(body).expect(400);
    expect(mocks.flex.applyIbkrFlexSync).not.toHaveBeenCalled();
  });

  it('answers the status, and drops a waiting review on cancel', async () => {
    await request(app).get(`${BASE}/ibkr-flex/sync`).expect(200, { state: 'reading' });
    await request(app).delete(`${BASE}/ibkr-flex/sync`).expect(204);
    expect(mocks.flex.clearIbkrFlexSync).toHaveBeenCalledWith(ALICE);
  });

  it('is off when broker connections are off', async () => {
    delete process.env.BROKER_TOKEN_KEY;
    await request(app).post(`${BASE}/ibkr-flex/sync/preview`).expect(503);
    await request(app)
      .post(`${BASE}/ibkr-flex/sync/apply`)
      .send({ previewState: STATE })
      .expect(503);
  });
});
