// The automatic sync record: the daily claim, the status Portfolio shows, and cleanup.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: { brokerAutoSync: db } }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const {
  autoSyncStatusOf,
  claimAutoSync,
  deleteAutoSyncs,
  finishAutoSync,
  hasAutoSyncClaim,
  latestAutoSyncs,
  markAutoSyncReviewed,
  AUTO_SYNC_INTERRUPTED_MS,
  KEPT_AUTO_SYNCS,
} = await import('../services/brokers/autoSyncRecord.js');

const USER = 'user-1';
const STARTED = new Date('2026-12-15T13:10:00.000Z');
const FINISHED = new Date('2026-12-15T13:11:00.000Z');
const record = (overrides: Record<string, unknown> = {}) => ({
  result: 'synced',
  reason: null,
  syncRunId: 'run-1',
  startedAt: STARTED,
  finishedAt: FINISHED,
  reviewedAt: null,
  ...overrides,
});

beforeEach(() => vi.clearAllMocks());

describe('the daily claim', () => {
  it('claims a day once, keyed by user, connector and local date', async () => {
    db.create.mockResolvedValue({ id: 'auto-1' });
    await expect(claimAutoSync(USER, 'ibkr-flex', '2026-12-15')).resolves.toBe('auto-1');
    expect(db.create).toHaveBeenCalledWith({
      data: {
        userId: USER,
        connector: 'ibkr-flex',
        scheduledLocalDate: '2026-12-15',
        result: 'running',
      },
      select: { id: true },
    });
  });

  it('answers null when another instance holds the claim', async () => {
    db.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(claimAutoSync(USER, 'ibkr-flex', '2026-12-15')).resolves.toBeNull();
  });

  it('passes on any other database error', async () => {
    db.create.mockRejectedValue(Object.assign(new Error('down'), { code: 'P1001' }));
    await expect(claimAutoSync(USER, 'ibkr-flex', '2026-12-15')).rejects.toThrow('down');
  });

  it('checks a claim by its unique key', async () => {
    db.findUnique.mockResolvedValue({ id: 'auto-1' });
    await expect(hasAutoSyncClaim(USER, 'tiger-oauth', '2026-12-15')).resolves.toBe(true);
    expect(db.findUnique).toHaveBeenCalledWith({
      where: {
        userId_connector_scheduledLocalDate: {
          userId: USER,
          connector: 'tiger-oauth',
          scheduledLocalDate: '2026-12-15',
        },
      },
      select: { id: true },
    });
  });
});

describe('finishing a run', () => {
  it('records the outcome on the user’s own row and keeps the newest records', async () => {
    const cutoff = new Date('2026-11-15T13:10:00.000Z');
    db.findMany.mockResolvedValue([{ startedAt: cutoff }]);
    await finishAutoSync('auto-1', USER, 'ibkr-flex', { result: 'needs-review', reason: 'closes' });
    expect(db.update).toHaveBeenCalledWith({
      where: { id: 'auto-1', userId: USER },
      data: expect.objectContaining({ result: 'needs-review', reason: 'closes', syncRunId: null }),
    });
    expect(db.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: KEPT_AUTO_SYNCS - 1, take: 1 })
    );
    expect(db.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER, connector: 'ibkr-flex', startedAt: { lt: cutoff } },
    });
  });
});

describe('status', () => {
  it('shows a needs-review run as waiting until the owner saves or dismisses it', () => {
    expect(autoSyncStatusOf(record({ result: 'needs-review', reason: 'new-link' }))).toEqual({
      result: 'needs-review',
      reason: 'new-link',
      at: FINISHED.toISOString(),
      runId: 'run-1',
      needsReview: true,
    });
    expect(
      autoSyncStatusOf(record({ result: 'needs-review', reviewedAt: FINISHED })).needsReview
    ).toBe(false);
  });

  it('shows a run cut off by a restart as failed', () => {
    const running = record({ result: 'running', finishedAt: null, syncRunId: null });
    const soon = STARTED.getTime() + 60_000;
    expect(autoSyncStatusOf(running, soon)).toMatchObject({ result: 'running' });
    const later = STARTED.getTime() + AUTO_SYNC_INTERRUPTED_MS + 1;
    expect(autoSyncStatusOf(running, later)).toMatchObject({
      result: 'failed',
      reason: 'interrupted',
      at: STARTED.toISOString(),
    });
  });

  it('shows an unknown stored code as failed, never raw', () => {
    expect(autoSyncStatusOf(record({ result: 'something' })).result).toBe('failed');
  });

  it('lists the newest run of each connector for the user only', async () => {
    db.findFirst.mockImplementation(async ({ where }: any) =>
      where.connector === 'ibkr-flex' ? record() : null
    );
    const latest = await latestAutoSyncs(USER);
    expect(latest['tiger-oauth']).toBeNull();
    expect(latest['ibkr-flex']).toMatchObject({ result: 'synced' });
    for (const [args] of db.findFirst.mock.calls) expect(args.where.userId).toBe(USER);
  });
});

describe('review and cleanup', () => {
  it('marks only the user’s waiting reviews for one connector as done', async () => {
    await markAutoSyncReviewed(USER, 'tiger-oauth');
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { userId: USER, connector: 'tiger-oauth', result: 'needs-review', reviewedAt: null },
      data: { reviewedAt: expect.any(Date) },
    });
  });

  it('a saved review ends only the reviews of runs that started at or before its read', async () => {
    const readAt = new Date('2026-12-15T14:00:00.000Z');
    await markAutoSyncReviewed(USER, 'ibkr-flex', readAt);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: {
        userId: USER,
        connector: 'ibkr-flex',
        result: 'needs-review',
        reviewedAt: null,
        startedAt: { lte: readAt },
      },
      data: { reviewedAt: expect.any(Date) },
    });
  });

  it('deletes one connector’s records on disconnect', async () => {
    await deleteAutoSyncs(USER, 'ibkr-flex');
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { userId: USER, connector: 'ibkr-flex' } });
  });
});
