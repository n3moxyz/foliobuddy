import { beforeEach, describe, expect, it, vi } from 'vitest';

// SYNTHETIC user ids only. The row lock itself is Postgres behaviour. These tests pin the
// query that takes it and the checks around it.

const mocks = vi.hoisted(() => ({
  rows: [] as { createdAt: Date }[],
  queries: [] as { sql: string; values: unknown[] }[],
}));

vi.mock('../lib/prisma.js', () => {
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      mocks.queries.push({ sql: strings.join('?'), values });
      return mocks.rows;
    },
  };
  return { prisma: { $transaction: async (run: (client: typeof tx) => unknown) => run(tx) } };
});

const { whileIbkrFlexConnected } = await import('../services/brokers/credentialStore.js');

const CONNECTED = new Date('2026-11-01T00:00:00.000Z');

beforeEach(() => {
  mocks.rows = [];
  mocks.queries = [];
});

describe('whileIbkrFlexConnected', () => {
  it('writes while the same connection is locked in place', async () => {
    mocks.rows = [{ createdAt: new Date(CONNECTED) }];
    const write = vi.fn(async () => undefined);
    await expect(whileIbkrFlexConnected('user-alice', CONNECTED, write)).resolves.toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.queries[0].sql).toMatch(/FROM "BrokerCredential"/);
    expect(mocks.queries[0].sql).toMatch(/FOR KEY SHARE/);
    expect(mocks.queries[0].values).toEqual(['user-alice', 'ibkr-flex']);
  });

  it('writes nothing after a disconnect or a reconnect', async () => {
    const write = vi.fn(async () => undefined);
    await expect(whileIbkrFlexConnected('user-alice', CONNECTED, write)).resolves.toBe(false);
    mocks.rows = [{ createdAt: new Date('2026-12-02T00:00:00.000Z') }];
    await expect(whileIbkrFlexConnected('user-alice', CONNECTED, write)).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});
