// Sync Tiger: the service that holds one previewed Tiger read and applies exactly it.
// Synthetic data only.
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SYNC_NOW,
  SYNC_USER,
  fakeSyncTx,
  handEntered,
  tigerBystanders,
  tigerCashRow,
  tigerSnapshot,
} from './helpers/tigerSync.js';

const state = vi.hoisted(() => ({
  tx: null as any,
  fetch: vi.fn(),
  held: vi.fn(),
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
  fetchStoredTigerSnapshot: state.fetch,
  tigerConnectionHeld: state.held,
}));

const {
  applyTigerSync,
  clearTigerSync,
  resetTigerSync,
  restoreTigerSync,
  startTigerSyncPreview,
  tigerCashPosition,
  tigerSyncReading,
  tigerSyncRuns,
  tigerSyncStatus,
  MAX_TIGER_PREVIEWS,
  TIGER_PREVIEW_TTL_MS,
} = await import('../services/brokers/tigerSync.js');
const { tigerJobQueue } = await import('../services/brokers/flexJobQueue.js');

const KEYRING = {} as any;
const DEPS = { refresh: vi.fn(), revoke: vi.fn(), connector: {} } as any;
const CONNECTED = new Date('2026-12-14T02:00:00.000Z');
const ok = (snapshot = tigerSnapshot()) => ({ result: 'ok', snapshot, connectedAt: CONNECTED });
const owned = () => [handEntered('ALFA', 10, 40), handEntered('BRVO', 5, 22), tigerCashRow()];

async function preview(userId = SYNC_USER) {
  const outcome = startTigerSyncPreview(userId, KEYRING, DEPS);
  await tigerJobQueue.idle();
  return outcome;
}
async function ready() {
  await preview();
  const status = tigerSyncStatus(SYNC_USER);
  if (status.state !== 'ready') throw new Error(`expected a ready preview: ${inspect(status)}`);
  return status;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SYNC_NOW);
  resetTigerSync();
  state.tx = fakeSyncTx([...owned(), ...tigerBystanders()]);
  state.fetch.mockResolvedValue(ok());
  state.held.mockResolvedValue(true);
});
afterEach(async () => {
  await tigerJobQueue.idle();
  vi.useRealTimers();
});

describe('preview', () => {
  it('reads Tiger on the job queue and holds a preview, writing nothing', async () => {
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
    expect(startTigerSyncPreview(SYNC_USER, KEYRING, DEPS)).toBe('queued');
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'reading' });
    expect(tigerSyncReading(SYNC_USER)).toBe(true);
    expect(tigerJobQueue.has(SYNC_USER)).toBe(true);
    await tigerJobQueue.idle();
    expect(state.fetch).toHaveBeenCalledWith(SYNC_USER, KEYRING, DEPS);
    const status = tigerSyncStatus(SYNC_USER);
    expect(status).toMatchObject({
      state: 'ready',
      previewState: expect.stringMatching(/^[a-f0-9]{64}$/),
      asOf: tigerSnapshot().asOf,
      expiresAt: new Date(SYNC_NOW.getTime() + TIGER_PREVIEW_TTL_MS).toISOString(),
      unchanged: false,
    });
    expect(state.tx.position.update).not.toHaveBeenCalled();
    expect(state.tx.runs).toHaveLength(0);
  });

  it('shows the owner the review and the cash, never the snapshot or the account', async () => {
    const status = await ready();
    expect(Object.keys(status).sort()).toEqual(
      ['asOf', 'cash', 'expiresAt', 'previewState', 'review', 'state', 'unchanged'].sort()
    );
    expect(status.review.map((r: any) => r.symbol)).toEqual(['ALFA', 'BRVO', 'USD']);
    expect(status.cash).toMatchObject({ source: 'tiger', netCashUsd: 321.5 });
    const text = JSON.stringify(status);
    for (const hidden of ['accountRef', 'executions', 'instrumentId', 'holdings', '"0001"'])
      expect(text).not.toContain(hidden);
  });

  it('answers a second request while reading without a second Tiger read', async () => {
    expect(startTigerSyncPreview(SYNC_USER, KEYRING, DEPS)).toBe('queued');
    expect(startTigerSyncPreview(SYNC_USER, KEYRING, DEPS)).toBe('reading');
    await tigerJobQueue.idle();
    expect(state.fetch).toHaveBeenCalledTimes(1);
  });

  it('waits its turn when a connection check holds the queue', async () => {
    tigerJobQueue.enqueue(SYNC_USER, async () => {});
    expect(startTigerSyncPreview(SYNC_USER, KEYRING, DEPS)).toBe('busy');
    await tigerJobQueue.idle();
    expect(state.fetch).not.toHaveBeenCalled();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
  });

  it.each(['token-expired', 'changed', 'unsupported', 'account-changed', 'rate-limited'])(
    'stops on a Tiger read that ended %s, with the code only',
    async (result) => {
      state.fetch.mockResolvedValue({ result });
      await preview();
      expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'failed', result });
      expect(state.tx.position.findMany).not.toHaveBeenCalled();
    }
  );

  it('stops when no Tiger connection is saved, or it changed during the read', async () => {
    state.fetch.mockResolvedValue(null);
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({
      state: 'failed',
      message: 'Tiger is not connected, or the connection changed. Connect Tiger in Settings.',
    });
  });

  it('stops when Tiger is not set up on this server', async () => {
    startTigerSyncPreview(SYNC_USER, KEYRING, null);
    await tigerJobQueue.idle();
    expect(state.fetch).not.toHaveBeenCalled();
    expect(tigerSyncStatus(SYNC_USER).state).toBe('failed');
  });

  it('forgets a failed read after the preview lifetime', async () => {
    startTigerSyncPreview(SYNC_USER, KEYRING, null);
    await tigerJobQueue.idle();
    expect(tigerSyncStatus(SYNC_USER, Date.now() + TIGER_PREVIEW_TTL_MS - 1_000).state).toBe(
      'failed'
    );
    expect(tigerSyncStatus(SYNC_USER, Date.now() + TIGER_PREVIEW_TTL_MS + 1_000)).toEqual({
      state: 'idle',
    });
  });

  it('refuses a snapshot that names no account or another storage location', async () => {
    state.fetch.mockResolvedValue(ok(tigerSnapshot({ accountRef: undefined })));
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'failed', result: 'rejected' });
    state.fetch.mockResolvedValue(ok(tigerSnapshot({ storageLocation: 'IBKR' })));
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'failed', result: 'rejected' });
    expect(state.tx.position.update).not.toHaveBeenCalled();
  });

  it('reports a reconcile refusal in its own words', async () => {
    state.tx = fakeSyncTx([handEntered('ALFA', 10, 40), tigerCashRow()]);
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({
      state: 'failed',
      message: 'BRVO: add or resolve exactly one Tiger holding before syncing',
    });
  });

  it('needs the Tiger cash record first', async () => {
    state.tx = fakeSyncTx([handEntered('ALFA', 10, 40), handEntered('BRVO', 5, 22)]);
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({
      state: 'failed',
      message: 'Select exactly one owned Tiger USD cash position',
    });
  });

  it('hides an unexpected error, and logs its class only', async () => {
    state.fetch.mockRejectedValue(new Error('secret reply fake-access-canary'));
    await preview();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({
      state: 'failed',
      message: 'The Tiger sync could not be prepared. Try again later.',
    });
    expect(inspect(state.logger.error.mock.calls)).not.toContain('canary');
  });

  it('drops a read that was cancelled while it ran', async () => {
    let release!: (value: unknown) => void;
    state.fetch.mockReturnValue(new Promise((resolve) => (release = resolve)));
    startTigerSyncPreview(SYNC_USER, KEYRING, DEPS);
    clearTigerSync(SYNC_USER);
    release(ok());
    await tigerJobQueue.idle();
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
  });

  it('forgets a preview after its time limit', async () => {
    await ready();
    vi.setSystemTime(SYNC_NOW.getTime() + TIGER_PREVIEW_TTL_MS);
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
  });

  it('holds a bounded number of previews, newest kept', async () => {
    for (let i = 0; i <= MAX_TIGER_PREVIEWS; i += 1) {
      state.tx = fakeSyncTx(owned().map((p) => ({ ...p, userId: `user-${i}` })));
      await preview(`user-${i}`);
    }
    expect(tigerSyncStatus('user-0')).toEqual({ state: 'idle' });
    expect(tigerSyncStatus(`user-${MAX_TIGER_PREVIEWS}`).state).toBe('ready');
  });

  it('keeps each user’s preview to that user', async () => {
    await ready();
    expect(tigerSyncStatus('user-2')).toEqual({ state: 'idle' });
    await expect(
      applyTigerSync('user-2', (tigerSyncStatus(SYNC_USER) as any).previewState)
    ).rejects.toThrow('This Tiger preview has expired. Sync again.');
  });
});

describe('apply', () => {
  it('saves exactly the reviewed preview, verifies it and makes no second Tiger read', async () => {
    const { previewState } = await ready();
    const untouched = structuredClone(state.tx.positions.slice(3));
    const result = await applyTigerSync(SYNC_USER, previewState);
    expect(result).toMatchObject({
      applied: true,
      verified: true,
      runId: 'run-1',
      unchanged: false,
    });
    expect(state.fetch).toHaveBeenCalledTimes(1);
    expect(state.held).toHaveBeenCalledWith(state.tx, SYNC_USER, CONNECTED, '0001');
    expect(state.tx.positions[0]).toMatchObject({ quantity: 12, ibkrContractId: 7001 });
    expect(state.tx.positions[2]).toMatchObject({ quantity: 321.5 });
    expect(state.tx.positions.slice(3)).toEqual(untouched);
    expect(state.tx.runs[0]).toMatchObject({ storageLocation: 'Tiger', kind: 'sync' });
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
    expect(JSON.stringify(result)).not.toContain('instrumentId');
  });

  it('refuses a state other than the one reviewed, and writes nothing', async () => {
    await ready();
    await expect(applyTigerSync(SYNC_USER, 'f'.repeat(64))).rejects.toThrow(
      'This is not the latest Tiger preview. Sync again.'
    );
    expect(state.tx.position.update).not.toHaveBeenCalled();
    expect(tigerSyncStatus(SYNC_USER).state).toBe('ready');
  });

  it('refuses without a preview, and after the time limit', async () => {
    await expect(applyTigerSync(SYNC_USER, 'a'.repeat(64))).rejects.toThrow(
      'This Tiger preview has expired. Sync again.'
    );
    const { previewState } = await ready();
    await expect(
      applyTigerSync(SYNC_USER, previewState, SYNC_NOW.getTime() + TIGER_PREVIEW_TTL_MS)
    ).rejects.toThrow('This Tiger preview has expired. Sync again.');
    expect(state.tx.position.update).not.toHaveBeenCalled();
  });

  it('stops when Tiger was disconnected or connected again after the read', async () => {
    const { previewState } = await ready();
    state.held.mockResolvedValue(false);
    await expect(applyTigerSync(SYNC_USER, previewState)).rejects.toThrow(
      'Tiger was disconnected or connected again after this preview. Sync again.'
    );
    expect(state.tx.position.update).not.toHaveBeenCalled();
    expect(state.tx.runs).toHaveLength(0);
    // The preview is spent: the owner reads Tiger again.
    expect(tigerSyncStatus(SYNC_USER)).toEqual({ state: 'idle' });
  });

  it('stops when the Tiger rows changed after the preview', async () => {
    const { previewState } = await ready();
    state.tx.positions[0].quantity = 11;
    await expect(applyTigerSync(SYNC_USER, previewState)).rejects.toThrow(
      'Tiger records or FX changed after preview; preview again'
    );
    expect(state.tx.runs).toHaveLength(0);
  });

  it('refuses a second apply while the first is being saved', async () => {
    const { previewState } = await ready();
    let release!: (value: boolean) => void;
    state.held.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const first = applyTigerSync(SYNC_USER, previewState);
    await expect(applyTigerSync(SYNC_USER, previewState)).rejects.toThrow(
      'This Tiger sync is already being saved. Wait a moment.'
    );
    release(true);
    await expect(first).resolves.toMatchObject({ applied: true });
    expect(state.tx.runs).toHaveLength(1);
  });

  it('reports a saved run whose rows no longer match as not verified', async () => {
    const { previewState } = await ready();
    const create = state.tx.ibkrSyncRun.create.getMockImplementation();
    state.tx.ibkrSyncRun.create.mockImplementation(async (args: any) => {
      const run = await create(args);
      state.tx.positions[0].quantity = 13; // changed right after the save
      return run;
    });
    await expect(applyTigerSync(SYNC_USER, previewState)).resolves.toMatchObject({
      applied: true,
      verified: false,
    });
  });

  it('drops a held preview on clear, so a disconnect or a new login ends it', async () => {
    const { previewState } = await ready();
    clearTigerSync(SYNC_USER);
    await expect(applyTigerSync(SYNC_USER, previewState)).rejects.toThrow(
      'This Tiger preview has expired. Sync again.'
    );
  });
});

describe('cash record, runs and restore', () => {
  it('creates the Tiger USD cash record at zero when missing, and finds it afterwards', async () => {
    state.tx = fakeSyncTx([handEntered('ALFA', 10, 40), ...tigerBystanders()]);
    const created = await tigerCashPosition(SYNC_USER);
    expect(state.tx.position.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: SYNC_USER,
          quantity: 0,
          storageType: 'BROKERAGE',
          storageLocation: 'Tiger',
        }),
      })
    );
    await expect(tigerCashPosition(SYNC_USER)).resolves.toEqual(created);
    expect(state.tx.position.create).toHaveBeenCalledTimes(1);
  });

  it('lists Tiger runs only, and restores one', async () => {
    const { previewState } = await ready();
    await applyTigerSync(SYNC_USER, previewState);
    state.tx.runs.push({ id: 'ibkr-run', userId: SYNC_USER, storageLocation: 'IBKR' });
    const runs = await tigerSyncRuns(SYNC_USER);
    expect(runs.map((r: any) => r.id)).toEqual(['run-1']);
    const previewed = await restoreTigerSync(SYNC_USER, 'run-1', false);
    expect(Object.keys(previewed).sort()).toEqual(['applied', 'review', 'runId']);
    expect(previewed.applied).toBe(false);
    await expect(restoreTigerSync(SYNC_USER, 'run-1', true)).resolves.toMatchObject({
      applied: true,
    });
    expect(state.tx.positions[0]).toMatchObject({ quantity: 10, ibkrContractId: null });
    await expect(restoreTigerSync(SYNC_USER, 'ibkr-run', true)).rejects.toThrow(
      'Tiger checkpoint is unavailable or already restored'
    );
  });
});
