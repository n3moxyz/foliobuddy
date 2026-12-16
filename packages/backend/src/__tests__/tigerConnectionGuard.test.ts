import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { ibkrFlexConnectionHeld, tigerConnectionHeld } =
  await import('../services/brokers/credentialStore.js');

const CONNECTED = new Date('2026-12-14T02:00:00.000Z');
function tx(rows: unknown[]) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  return {
    calls,
    $queryRaw: (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: strings.join('?'), values });
      return rows;
    }) as any,
  };
}

describe('tigerConnectionHeld', () => {
  it('is true for the same connection and account, and locks the user’s Tiger row', async () => {
    const client = tx([{ createdAt: new Date(CONNECTED), accountIdLast4: '0001' }]);
    await expect(tigerConnectionHeld(client, 'user-alice', CONNECTED, '0001')).resolves.toBe(true);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].sql).toMatch(/FOR KEY SHARE/);
    expect(client.calls[0].values).toEqual(['user-alice', 'tiger-oauth']);
  });

  it('is false after a disconnect', async () => {
    await expect(tigerConnectionHeld(tx([]), 'user-alice', CONNECTED, '0001')).resolves.toBe(false);
  });

  it('is false for a connection made again after a disconnect', async () => {
    const later = tx([{ createdAt: new Date(CONNECTED.getTime() + 1), accountIdLast4: '0001' }]);
    await expect(tigerConnectionHeld(later, 'user-alice', CONNECTED, '0001')).resolves.toBe(false);
  });

  it('is false for another account', async () => {
    const other = tx([{ createdAt: new Date(CONNECTED), accountIdLast4: '0002' }]);
    await expect(tigerConnectionHeld(other, 'user-alice', CONNECTED, '0001')).resolves.toBe(false);
  });
});

describe('ibkrFlexConnectionHeld', () => {
  it('locks the user’s IBKR Flex row and checks the same connection and account', async () => {
    const client = tx([{ createdAt: new Date(CONNECTED), accountIdLast4: '0001' }]);
    await expect(ibkrFlexConnectionHeld(client, 'user-alice', CONNECTED, '0001')).resolves.toBe(
      true
    );
    expect(client.calls[0].sql).toMatch(/FOR KEY SHARE/);
    expect(client.calls[0].values).toEqual(['user-alice', 'ibkr-flex']);
  });

  it('is false after a disconnect, a new connection or for another account', async () => {
    const later = tx([{ createdAt: new Date(CONNECTED.getTime() + 1), accountIdLast4: '0001' }]);
    const other = tx([{ createdAt: new Date(CONNECTED), accountIdLast4: '0002' }]);
    for (const client of [tx([]), later, other])
      await expect(ibkrFlexConnectionHeld(client, 'user-alice', CONNECTED, '0001')).resolves.toBe(
        false
      );
  });
});
