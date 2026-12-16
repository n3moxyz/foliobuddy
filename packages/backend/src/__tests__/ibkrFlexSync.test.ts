// The IBKR review: one Flex report, previewed and saved through the shared session.
// Synthetic data only.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SYNC_NOW,
  SYNC_USER,
  asset,
  fakeSyncTx,
  row,
  tigerCashRow,
  tigerSnapshot,
} from './helpers/tigerSync.js';
import type { BrokerSnapshot } from '../services/brokers/snapshot.js';

const state = vi.hoisted(() => ({
  tx: null as any,
  fetch: vi.fn(),
  held: vi.fn(),
  saveCosts: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../lib/prisma.js', () => ({
  prisma: {
    get ibkrSyncRun() {
      return state.tx.ibkrSyncRun;
    },
  },
}));
vi.mock('../lib/logger.js', () => ({ logger: state.logger }));
vi.mock('../services/unitTrustNavService.js', () => ({
  navTransaction: (work: (tx: unknown) => unknown) => work(state.tx),
}));
vi.mock('../services/brokers/credentialStore.js', () => ({
  fetchStoredIbkrFlexSnapshot: state.fetch,
  ibkrFlexConnectionHeld: state.held,
}));
vi.mock('../services/brokers/statementCosts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/brokers/statementCosts.js')>()),
  saveStatementCosts: state.saveCosts,
}));

const {
  applyIbkrFlexSync,
  ibkrFlexSyncStatus,
  resetIbkrFlexSync,
  startIbkrFlexSyncPreview,
  FLEX_REVIEW_COOLDOWN_MS,
} = await import('../services/brokers/ibkrFlexSync.js');
const { flexJobQueue } = await import('../services/brokers/flexJobQueue.js');

const CONNECTED = new Date('2026-12-01T00:00:00.000Z');
const CLOSE = new Date('2026-12-15T04:59:59.000Z');
const report = (): BrokerSnapshot => ({
  ...tigerSnapshot(),
  source: 'ibkr-flex',
  storageLocation: 'IBKR',
  readStartedAt: CLOSE.toISOString(),
  asOf: CLOSE.toISOString(),
});
const ibkrRows = () =>
  [
    row({ id: 'alfa', asset: asset({ symbol: 'ALFA' }), quantity: 12, avgCostUsd: 40 }),
    row({ id: 'brvo', asset: asset({ symbol: 'BRVO' }), quantity: 5, avgCostUsd: 20 }),
    tigerCashRow({ id: 'cash' }),
  ].map((r) => ({ ...r, storageLocation: 'IBKR', ibkrSyncedAt: null }));

async function preview(now = () => SYNC_NOW.getTime()) {
  const outcome = startIbkrFlexSyncPreview(SYNC_USER, {} as any, now);
  await flexJobQueue.idle();
  return outcome;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SYNC_NOW);
  resetIbkrFlexSync();
  state.tx = fakeSyncTx(ibkrRows());
  state.fetch.mockResolvedValue({ result: 'ok', snapshot: report(), connectedAt: CONNECTED });
  state.held.mockResolvedValue(true);
  state.saveCosts.mockResolvedValue('saved');
});

describe('the IBKR review', () => {
  it('reads one report, saves its statement costs and holds a preview', async () => {
    await expect(preview()).resolves.toBe('queued');
    const status = ibkrFlexSyncStatus(SYNC_USER);
    expect(status).toMatchObject({ state: 'ready', unchanged: false, asOf: CLOSE.toISOString() });
    expect(state.saveCosts).toHaveBeenCalledWith(SYNC_USER, report(), CONNECTED);
    expect(state.tx.runs).toHaveLength(0);
    expect(JSON.stringify(status)).not.toContain('instrumentId');
  });

  it('still previews when saving the statement costs fails, and logs the class only', async () => {
    state.saveCosts.mockRejectedValue(new Error('fake-statement-canary'));
    await preview();
    expect(ibkrFlexSyncStatus(SYNC_USER)).toMatchObject({ state: 'ready' });
    expect(JSON.stringify(state.logger.error.mock.calls)).not.toContain('canary');
  });

  it('saves the reviewed preview while the Flex connection is still saved', async () => {
    await preview();
    const status = ibkrFlexSyncStatus(SYNC_USER);
    if (status.state !== 'ready') throw new Error('expected a preview');
    await expect(applyIbkrFlexSync(SYNC_USER, status.previewState)).resolves.toMatchObject({
      applied: true,
      verified: true,
    });
    expect(state.held).toHaveBeenCalledWith(state.tx, SYNC_USER, CONNECTED, '0001');
    expect(state.tx.positions[0]).toMatchObject({ ibkrContractId: 7001 });
    expect(state.tx.runs[0]).toMatchObject({ storageLocation: 'IBKR' });
  });

  it('tells the caller when the saved review read started', async () => {
    // The read starts at this time. Its preview is applied later.
    const readAt = SYNC_NOW.getTime() - 60_000;
    await preview(() => readAt);
    const status = ibkrFlexSyncStatus(SYNC_USER);
    if (status.state !== 'ready') throw new Error('expected a preview');
    const saved = await applyIbkrFlexSync(SYNC_USER, status.previewState);
    expect(saved.readAt).toEqual(new Date(readAt));
  });

  it('refuses the save after a disconnect, and writes nothing', async () => {
    await preview();
    const status = ibkrFlexSyncStatus(SYNC_USER);
    if (status.state !== 'ready') throw new Error('expected a preview');
    state.held.mockResolvedValue(false);
    await expect(applyIbkrFlexSync(SYNC_USER, status.previewState)).rejects.toThrow(
      'IBKR Flex was disconnected or connected again after this preview. Review again.'
    );
    expect(state.tx.runs).toHaveLength(0);
  });

  it('reads IBKR at most once in the cooldown', async () => {
    let now = SYNC_NOW.getTime();
    await preview(() => now);
    expect(startIbkrFlexSyncPreview(SYNC_USER, {} as any, () => now)).toBe('cooldown');
    now += FLEX_REVIEW_COOLDOWN_MS;
    await expect(preview(() => now)).resolves.toBe('queued');
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });

  it('shows a report that is already saved as nothing new', async () => {
    await preview();
    const status = ibkrFlexSyncStatus(SYNC_USER);
    if (status.state !== 'ready') throw new Error('expected a preview');
    await applyIbkrFlexSync(SYNC_USER, status.previewState);
    vi.setSystemTime(SYNC_NOW.getTime() + FLEX_REVIEW_COOLDOWN_MS);
    await preview(() => SYNC_NOW.getTime() + FLEX_REVIEW_COOLDOWN_MS);
    expect(ibkrFlexSyncStatus(SYNC_USER)).toEqual({
      state: 'failed',
      message: 'This IBKR report is already saved. Nothing new to review.',
    });
  });
});
