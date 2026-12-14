// The Tiger side of the reconciliation pipeline (Phase 3 step 3). It mirrors
// ibkrReconcile.test.ts for `storageLocation = 'Tiger'`, fed by a broker snapshot instead
// of a Codex capture. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fictionalIbkrCapture } from './helpers/ibkr.js';
import {
  LAST_TIGER_SYNC,
  SYNC_NOW,
  SYNC_USER,
  asset,
  fakeSyncTx,
  handEntered,
  row,
  tigerBystanders,
  tigerCashRow,
  tigerSnapshot,
} from './helpers/tigerSync.js';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { reconcileIbkrInTransaction, restoreIbkrInTransaction } =
  await import('../services/ibkrSyncService.js');

const TIGER = 'Tiger' as const;
const owned = () => [handEntered('ALFA', 10, 40), handEntered('BRVO', 5, 22), tigerCashRow()];
const linked = (overrides: Record<string, unknown> = {}) =>
  row({
    id: 'tiger-alfa',
    asset: asset({ symbol: 'ALFA' }),
    quantity: 10,
    avgCostUsd: 40,
    avgCostNative: 40,
    costCurrency: 'USD',
    ibkrContractId: 7001,
    ibkrSyncedAt: LAST_TIGER_SYNC,
    ...overrides,
  });
const options = (snapshot = tigerSnapshot(), expectedState?: string) => ({
  kind: 'sync' as const,
  cashPositionId: 'tiger-cash',
  snapshot,
  storageLocation: TIGER,
  expectedState,
});
const tx = (positions: Record<string, any>[], runs: Record<string, any>[] = []) =>
  fakeSyncTx(positions, runs) as any;

async function applied(store: ReturnType<typeof tx>, snapshot = tigerSnapshot()) {
  const preview = await reconcileIbkrInTransaction(store, SYNC_USER, options(snapshot));
  if (!('state' in preview) || !preview.state) throw new Error('expected a preview');
  return reconcileIbkrInTransaction(store, SYNC_USER, options(snapshot, preview.state));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(SYNC_NOW);
});
afterEach(() => vi.useRealTimers());

describe('Tiger reconciliation', () => {
  it('previews the first run without writing: links by ticker, takes Tiger average costs', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    const before = structuredClone(store.positions);
    const result = await reconcileIbkrInTransaction(store, SYNC_USER, options());
    expect(result).toMatchObject({ applied: false, unchanged: false });
    expect(result.review).toEqual([
      expect.objectContaining({
        id: 'tiger-alfa',
        symbol: 'ALFA',
        cash: false,
        previousQuantity: 10,
        quantity: 12,
        previousAvgCostNative: null,
        avgCostNative: 41.5,
        costCurrency: 'USD',
      }),
      expect.objectContaining({ id: 'tiger-brvo', quantity: 5, avgCostNative: 20.25 }),
      expect.objectContaining({
        id: 'tiger-cash',
        cash: true,
        previousQuantity: 0,
        quantity: 321.5,
      }),
    ]);
    expect(store.positions).toEqual(before);
    expect(store.position.update).not.toHaveBeenCalled();
    expect(store.ibkrSyncRun.create).not.toHaveBeenCalled();
  });

  it('reads only the owner’s own Tiger brokerage rows', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    await applied(store);
    expect(store.queries.length).toBeGreaterThan(0);
    for (const where of store.queries)
      expect(where).toEqual({
        userId: SYNC_USER,
        storageType: 'BROKERAGE',
        storageLocation: 'Tiger',
        custodyOf: null,
      });
  });

  it('applies: links contract ids, writes Tiger cash, saves one Tiger run and touches no other row', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    const untouched = structuredClone(store.positions.slice(3));
    const result = await applied(store);
    expect(result).toMatchObject({ applied: true, unchanged: false, runId: 'run-1' });
    const byId = (id: string) => store.positions.find((p: any) => p.id === id);
    expect(byId('tiger-alfa')).toMatchObject({
      quantity: 12,
      avgCostNative: 41.5,
      costCurrency: 'USD',
      ibkrContractId: 7001,
      avgCostUsd: 40,
    });
    expect(byId('tiger-brvo')).toMatchObject({ quantity: 5, ibkrContractId: 7002 });
    expect(byId('tiger-cash')).toMatchObject({
      quantity: 321.5,
      avgCostUsd: 1,
      ibkrContractId: null,
      ibkrCash: expect.objectContaining({ source: 'tiger', netCashUsd: 321.5 }),
    });
    // The IBKR holding with the same contract id, the IBKR cash, another user's row, the
    // custody row and the row with no location are exactly as before.
    expect(store.positions.slice(3)).toEqual(untouched);
    for (const call of store.position.update.mock.calls)
      expect(['tiger-alfa', 'tiger-brvo', 'tiger-cash']).toContain(call[0].where.id);
    expect(store.runs).toHaveLength(1);
    expect(store.runs[0]).toMatchObject({
      userId: SYNC_USER,
      kind: 'sync',
      storageLocation: 'Tiger',
      source: expect.objectContaining({ source: 'tiger-oauth', storageLocation: 'Tiger' }),
    });
    expect(store.runs[0].after.map((p: any) => p.storageLocation)).toEqual([
      'Tiger',
      'Tiger',
      'Tiger',
    ]);
    // One cost note for each holding whose native average changed. None for cash.
    expect(store.costChanges.map((c: any) => [c.positionId, c.source, c.avgCostNative])).toEqual([
      ['tiger-alfa', 'live', 41.5],
      ['tiger-brvo', 'live', 20.25],
    ]);
  });

  it('answers the same snapshot again as unchanged, and writes nothing more', async () => {
    const store = tx(owned());
    await applied(store);
    const writes = store.position.update.mock.calls.length;
    const again = await reconcileIbkrInTransaction(store, SYNC_USER, options());
    expect(again).toMatchObject({ applied: true, unchanged: true, runId: 'run-1' });
    expect(store.position.update.mock.calls).toHaveLength(writes);
    expect(store.runs).toHaveLength(1);
  });

  it('refuses an apply whose preview state no longer matches', async () => {
    const store = tx(owned());
    const preview = await reconcileIbkrInTransaction(store, SYNC_USER, options());
    store.positions[0].quantity = 11; // edited after the preview
    await expect(
      reconcileIbkrInTransaction(store, SYNC_USER, options(tigerSnapshot(), (preview as any).state))
    ).rejects.toThrow('Tiger records or FX changed after preview; preview again');
    expect(store.position.update).not.toHaveBeenCalled();
    expect(store.runs).toHaveLength(0);
  });

  it('refuses a holding with no matching Tiger row, and never creates one', async () => {
    const store = tx([handEntered('ALFA', 10, 40), tigerCashRow()]);
    await expect(reconcileIbkrInTransaction(store, SYNC_USER, options())).rejects.toThrow(
      'BRVO: add or resolve exactly one Tiger holding before syncing'
    );
    expect(store.position.create).not.toHaveBeenCalled();
  });

  it('does not match a holding to the IBKR row with the same ticker and contract id', async () => {
    // The owner holds ALFA at IBKR only. Tiger reports ALFA too.
    const store = tx([tigerCashRow(), ...tigerBystanders()]);
    await expect(
      reconcileIbkrInTransaction(
        store,
        SYNC_USER,
        options(tigerSnapshot({ holdings: [tigerSnapshot().holdings[0]] }))
      )
    ).rejects.toThrow('ALFA: add or resolve exactly one Tiger holding before syncing');
  });

  it('refuses a hand-entered Tiger holding that Tiger does not report', async () => {
    const store = tx([...owned(), handEntered('CHLE', 2, 5)]);
    await expect(reconcileIbkrInTransaction(store, SYNC_USER, options())).rejects.toThrow(
      'CHLE: an unlinked holding is absent from Tiger; review required'
    );
  });

  it('needs the Tiger cash record', async () => {
    const store = tx([handEntered('ALFA', 10, 40), handEntered('BRVO', 5, 22)]);
    await expect(reconcileIbkrInTransaction(store, SYNC_USER, options())).rejects.toThrow(
      'Select an owned Tiger fiat cash position'
    );
  });

  it('does not accept the IBKR cash record as the Tiger cash anchor', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    await expect(
      reconcileIbkrInTransaction(store, SYNC_USER, { ...options(), cashPositionId: 'ibkr-cash' })
    ).rejects.toThrow('Select an owned Tiger fiat cash position');
  });

  it('closes a linked holding only with sales since the last sync that explain it', async () => {
    const sale = {
      id: 'order-1',
      symbol: 'ALFA',
      currency: 'USD',
      side: 'SELL' as const,
      quantity: 10,
      date: new Date(SYNC_NOW.getTime() - 3_600_000).toISOString(),
    };
    const snapshot = (executions: (typeof sale)[]) => tigerSnapshot({ holdings: [], executions });
    const closed = tx([linked(), tigerCashRow()]);
    await applied(closed, snapshot([sale]));
    // The saved run keeps the holdings and cash, never the broker's trade list.
    expect(closed.runs[0].source.executions).toEqual([]);
    expect(JSON.stringify(closed.runs[0])).not.toContain(sale.id);
    expect(closed.positions[0]).toMatchObject({
      quantity: 0,
      ibkrContractId: 7001,
      avgCostNative: 40,
    });
    await expect(
      reconcileIbkrInTransaction(tx([linked(), tigerCashRow()]), SYNC_USER, options(snapshot([])))
    ).rejects.toThrow('ALFA: missing holding needs complete closing-sale evidence');
    await expect(
      reconcileIbkrInTransaction(
        tx([linked(), tigerCashRow()]),
        SYNC_USER,
        options(snapshot([{ ...sale, quantity: 4 }]))
      )
    ).rejects.toThrow('ALFA: missing holding needs complete closing-sale evidence');
  });

  it('refuses a snapshot read before a newer saved Tiger sync', async () => {
    const store = tx([linked({ ibkrSyncedAt: SYNC_NOW }), tigerCashRow()]);
    await expect(reconcileIbkrInTransaction(store, SYNC_USER, options())).rejects.toThrow(
      'A newer Tiger sync or cash edit was saved after this capture started; read Tiger again'
    );
  });
});

describe('location rules', () => {
  it('refuses an IBKR snapshot for a Tiger run', async () => {
    const store = tx(owned());
    await expect(
      reconcileIbkrInTransaction(
        store,
        SYNC_USER,
        options(tigerSnapshot({ storageLocation: 'IBKR', source: 'ibkr-flex' }))
      )
    ).rejects.toThrow('This snapshot is not from the Tiger account');
  });

  it('refuses a Tiger snapshot for an IBKR run, the default', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    await expect(
      reconcileIbkrInTransaction(store, SYNC_USER, {
        kind: 'sync',
        cashPositionId: 'ibkr-cash',
        snapshot: tigerSnapshot(),
      })
    ).rejects.toThrow('This snapshot is not from the IBKR account');
    expect(store.position.update).not.toHaveBeenCalled();
  });

  it('refuses a Tiger run without a broker snapshot: no Codex capture, no manual cash edit', async () => {
    const store = tx(owned());
    for (const kind of ['sync', 'cash'] as const)
      await expect(
        reconcileIbkrInTransaction(store, SYNC_USER, {
          kind,
          cashPositionId: 'tiger-cash',
          input: fictionalIbkrCapture(SYNC_NOW),
          storageLocation: TIGER,
        })
      ).rejects.toThrow('Tiger needs a broker snapshot to sync');
  });

  it('refuses a snapshot for a cash edit, and statement costs with a snapshot', async () => {
    const store = tx(owned());
    await expect(
      reconcileIbkrInTransaction(store, SYNC_USER, { ...options(), kind: 'cash' })
    ).rejects.toThrow('A broker snapshot can only be used for a sync');
    await expect(
      reconcileIbkrInTransaction(store, SYNC_USER, { ...options(), statementCosts: true })
    ).rejects.toThrow('Statement costs apply to IBKR captures only');
  });

  it('refuses a snapshot that fails the common schema, with no broker detail', async () => {
    const store = tx(owned());
    const bad = {
      ...tigerSnapshot(),
      holdings: [{ ...tigerSnapshot().holdings[0], quantity: -1 }],
    };
    await expect(reconcileIbkrInTransaction(store, SYNC_USER, options(bad as any))).rejects.toThrow(
      'The broker returned unsupported data for this sync. Review your account.'
    );
  });
});

describe('Tiger restore', () => {
  it('puts back the rows from before the run, notes the costs, and marks the run restored', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    const before = structuredClone(store.positions);
    await applied(store);
    const preview = await restoreIbkrInTransaction(store, SYNC_USER, 'run-1', false, TIGER);
    expect(preview.applied).toBe(false);
    expect(store.runs[0].restoredAt).toBeNull();
    const result = await restoreIbkrInTransaction(store, SYNC_USER, 'run-1', true, TIGER);
    expect(result.applied).toBe(true);
    const strip = (rows: any[]) =>
      rows.map(({ marketValueUsd: _m, unrealizedPnL: _p, unrealizedPnLPct: _c, ...p }) => p);
    expect(strip(store.positions)).toEqual(strip(before));
    expect(store.positions[0]).toMatchObject({ ibkrContractId: null, avgCostNative: null });
    expect(store.runs[0].restoredAt).toBeInstanceOf(Date);
    expect(store.costChanges.filter((c: any) => c.source === 'restore')).toHaveLength(2);
    await expect(restoreIbkrInTransaction(store, SYNC_USER, 'run-1', true, TIGER)).rejects.toThrow(
      'Tiger checkpoint is unavailable or already restored'
    );
  });

  it('refuses when the Tiger rows changed after the run', async () => {
    const store = tx(owned());
    await applied(store);
    store.positions[0].quantity = 99;
    await expect(restoreIbkrInTransaction(store, SYNC_USER, 'run-1', true, TIGER)).rejects.toThrow(
      'Tiger records changed after this checkpoint; restoration needs review'
    );
  });

  it('never restores a Tiger run through the IBKR path, or an IBKR run through the Tiger path', async () => {
    const store = tx([...owned(), ...tigerBystanders()]);
    await applied(store);
    const writes = store.position.update.mock.calls.length;
    await expect(restoreIbkrInTransaction(store, SYNC_USER, 'run-1', true)).rejects.toThrow(
      'IBKR checkpoint is unavailable or already restored'
    );
    store.runs.push({
      id: 'ibkr-run',
      userId: SYNC_USER,
      storageLocation: 'IBKR',
      restoredAt: null,
      before: [],
      after: [],
    });
    await expect(
      restoreIbkrInTransaction(store, SYNC_USER, 'ibkr-run', true, TIGER)
    ).rejects.toThrow('Tiger checkpoint is unavailable or already restored');
    expect(store.position.update.mock.calls).toHaveLength(writes);
  });

  it('never restores another user’s run', async () => {
    const store = tx(owned());
    await applied(store);
    await expect(restoreIbkrInTransaction(store, 'user-2', 'run-1', true, TIGER)).rejects.toThrow(
      'Tiger checkpoint is unavailable or already restored'
    );
  });
});

describe('an IBKR run next to Tiger rows', () => {
  it('saves its run without naming a location, and leaves linked Tiger rows alone', async () => {
    const capture = fictionalIbkrCapture(SYNC_NOW);
    const stock = capture.second.positions[0];
    const symbol = /^(\S+) @/.exec(stock.contract_description)![1];
    const tigerTwin = linked({
      id: 'tiger-twin',
      asset: asset({ symbol }),
      ibkrContractId: stock.contract_id,
    });
    const store = tx([
      row({
        id: 'ibkr-stock',
        asset: asset({ symbol }),
        quantity: 1,
        avgCostUsd: 1,
        storageLocation: 'IBKR',
      }),
      row({
        id: 'ibkr-cash',
        asset: asset({
          symbol: 'USD',
          category: 'CASH',
          priceProvider: 'manual',
          providerAssetId: null,
          currentPriceUsd: 1,
        }),
        avgCostUsd: 1,
        storageLocation: 'IBKR',
      }),
      tigerTwin,
      tigerCashRow({ quantity: 77 }),
    ]);
    const tigerBefore = structuredClone(store.positions.slice(2));
    const input = { kind: 'sync' as const, cashPositionId: 'ibkr-cash', input: capture };
    const preview = await reconcileIbkrInTransaction(store, SYNC_USER, input);
    await reconcileIbkrInTransaction(store, SYNC_USER, {
      ...input,
      expectedState: (preview as any).state,
    });
    expect(store.positions.slice(2)).toEqual(tigerBefore);
    expect(store.positions[0].ibkrContractId).toBe(stock.contract_id);
    // The create call names no location: the column default makes it an IBKR run.
    expect(store.ibkrSyncRun.create.mock.calls[0][0].data).not.toHaveProperty('storageLocation');
    expect(store.runs[0].storageLocation).toBe('IBKR');
  });
});
