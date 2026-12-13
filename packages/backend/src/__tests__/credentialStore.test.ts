import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brokerCredentialTable } from './helpers/brokerCredentialTable.js';

const table = vi.hoisted(() => ({
  current: null as ReturnType<typeof brokerCredentialTable> | null,
}));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../lib/prisma.js', () => ({
  prisma: {
    get brokerCredential() {
      return table.current!.delegate;
    },
  },
}));
vi.mock('../lib/logger.js', () => ({ logger }));

const { brokerKeyring } = await import('../services/brokers/credentialCrypto.js');
const store = await import('../services/brokers/credentialStore.js');
const { IbkrFlexError } = await import('../services/brokers/ibkrFlex.js');
const { TigerOAuthError } = await import('../services/brokers/tigerOAuth.js');
const { AppError } = await import('../middleware/errorHandler.js');

// Fictional credentials. Distinctive, so a leak anywhere is easy to find.
const TOKEN = 'faketoken1234567890abcdef';
const BOB_TOKEN = 'bobtoken0987654321zyxwvu';
const ALICE = 'user-alice';
const BOB = 'user-bob';
const input = (token = TOKEN) => ({
  token,
  queryId: '1234567',
  expiresAt: new Date('2027-03-01T00:00:00.000Z'),
});

const newKeyring = () => brokerKeyring({ BROKER_TOKEN_KEY: randomBytes(32).toString('base64') })!;
const snapshot = (accountRef?: string) =>
  ({ version: 1, source: 'ibkr-flex', accountRef }) as never;
const connector = (fetchSnapshot: (credential: { token: string; queryId: string }) => unknown) => ({
  source: 'ibkr-flex' as const,
  fetchSnapshot: vi.fn(async (credential: { token: string; queryId: string }) =>
    fetchSnapshot(credential)
  ) as never,
});

let keyring: ReturnType<typeof newKeyring>;
beforeEach(() => {
  vi.clearAllMocks();
  table.current = brokerCredentialTable();
  keyring = newKeyring();
});
afterEach(() => {
  const logged = inspect(
    Object.values(logger).map((fn) => fn.mock.calls),
    { depth: 8 }
  );
  for (const secret of [TOKEN, BOB_TOKEN]) expect(logged).not.toContain(secret.slice(0, -4));
});

describe('fetchStoredIbkrFlexSnapshot', () => {
  it('passes the decrypted token to the connector and returns the snapshot', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const flex = connector(() => snapshot('0000'));
    const outcome = await store.fetchStoredIbkrFlexSnapshot(ALICE, keyring, flex);
    expect(flex.fetchSnapshot).toHaveBeenCalledWith({ token: TOKEN, queryId: '1234567' });
    // `connectedAt` names this connection, so a later write can check it still exists.
    expect(outcome).toEqual({
      result: 'ok',
      snapshot: snapshot('0000'),
      connectedAt: table.current!.row(ALICE)!.createdAt,
    });
    expect(table.current!.row(ALICE)).toMatchObject({ lastResult: 'ok', accountIdLast4: '0000' });
  });

  it('returns null when the user has no credential', async () => {
    const flex = connector(() => snapshot('0000'));
    expect(await store.fetchStoredIbkrFlexSnapshot(ALICE, keyring, flex)).toBeNull();
    expect(flex.fetchSnapshot).not.toHaveBeenCalled();
  });

  it('cannot decrypt a ciphertext copied into another user’s row', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    await store.saveIbkrFlexCredential(BOB, input(BOB_TOKEN), keyring);
    const alice = table.current!.row(ALICE)!;
    table.current!.set({
      ...table.current!.row(BOB)!,
      ciphertext: alice.ciphertext,
      iv: alice.iv,
      keyVersion: alice.keyVersion,
    });
    const flex = connector(() => snapshot('0000'));
    expect(await store.fetchStoredIbkrFlexSnapshot(BOB, keyring, flex)).toEqual({
      result: 'unreadable',
    });
    expect(flex.fetchSnapshot).not.toHaveBeenCalled();
    expect(table.current!.row(BOB)!.lastResult).toBe('unreadable');
  });

  it.each([
    ['another key', () => newKeyring()],
    ['another key version', () => ({ ...keyring, version: keyring.version + 1 })],
  ])('fails closed with %s and never calls the broker', async (_label, other) => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const flex = connector(() => snapshot('0000'));
    expect(await store.fetchStoredIbkrFlexSnapshot(ALICE, other(), flex)).toEqual({
      result: 'unreadable',
    });
    expect(flex.fetchSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['an IBKR Flex failure', new IbkrFlexError('ip-changed', 'x', 409), 'ip-changed'],
    ['a refused report', new AppError('Set Open Positions to Summary.', 422), 'unsupported'],
    ['an unexpected error', new TypeError(`bad ${TOKEN}`), 'error'],
  ])('records %s as a fixed code', async (_label, error, result) => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const flex = connector(() => {
      throw error;
    });
    expect(await store.fetchStoredIbkrFlexSnapshot(ALICE, keyring, flex)).toEqual({ result });
    expect(table.current!.row(ALICE)!.lastResult).toBe(result);
  });

  it('refuses a report that names no account', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const outcome = await store.fetchStoredIbkrFlexSnapshot(
      ALICE,
      keyring,
      connector(() => snapshot())
    );
    expect(outcome).toEqual({ result: 'rejected' });
    expect(table.current!.row(ALICE)!.accountIdLast4).toBeNull();
  });

  it('drops the result when the token is saved again during the fetch', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const flex = connector(async () => {
      await store.saveIbkrFlexCredential(ALICE, input(BOB_TOKEN), keyring);
      return snapshot('0000');
    });
    expect(await store.fetchStoredIbkrFlexSnapshot(ALICE, keyring, flex)).toBeNull();
    expect(table.current!.row(ALICE)).toMatchObject({
      tokenLast4: 'xwvu',
      lastResult: null,
      accountIdLast4: null,
    });
  });

  it('drops the result when the user disconnects during the fetch', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    const flex = connector(async () => {
      await store.deleteIbkrFlexCredential(ALICE);
      return snapshot('0000');
    });
    expect(await store.fetchStoredIbkrFlexSnapshot(ALICE, keyring, flex)).toBeNull();
    expect(table.current!.row(ALICE)).toBeUndefined();
  });
});

describe('deleteIbkrFlexCredential', () => {
  it('reports whether a row was removed, for this user only', async () => {
    await store.saveIbkrFlexCredential(ALICE, input(), keyring);
    expect(await store.deleteIbkrFlexCredential(BOB)).toBe(false);
    expect(await store.deleteIbkrFlexCredential(ALICE)).toBe(true);
  });
});

describe('Tiger credentials', () => {
  // Fictional values, distinctive so a leak anywhere is easy to find.
  const REFRESH = 'fake-tiger-refresh-canary-8d2e41b7';
  const ROTATED = 'fake-tiger-rotated-canary-93af00c1';
  const ACCESS = 'fake-tiger-access-canary-51c0aa';
  const ACCOUNT = '99990001';
  const EXPIRES = new Date('2026-12-29T02:00:00.000Z');
  const tigerInput = (refreshToken = REFRESH, account = ACCOUNT) => ({
    refreshToken,
    account,
    expiresAt: EXPIRES,
  });
  const tigerRow = (userId = ALICE) => table.current!.row(userId, 'tiger-oauth');
  const tigerSnapshot = (accountRef?: string) =>
    ({ version: 1, source: 'tiger-oauth', accountRef }) as never;
  type TigerDeps = Parameters<typeof store.fetchStoredTigerSnapshot>[2];
  function deps(overrides: { refresh?: TigerDeps['refresh'] } = {}) {
    return {
      refresh: vi.fn(async (refreshToken: string) => ({ accessToken: ACCESS, refreshToken })),
      revoke: vi.fn(async () => true),
      now: () => Date.parse('2026-12-14T02:00:00.000Z'),
      ...overrides,
      connector: {
        source: 'tiger-oauth' as const,
        fetchSnapshot: vi.fn(async () => tigerSnapshot('0001')),
      },
    };
  }

  afterEach(() => {
    const logged = inspect(
      Object.values(logger).map((fn) => fn.mock.calls),
      { depth: 8 }
    );
    for (const secret of [REFRESH, ROTATED, ACCESS, ACCOUNT]) expect(logged).not.toContain(secret);
  });

  describe('token rotation races', () => {
    const rotating = () =>
      deps({ refresh: async () => ({ accessToken: ACCESS, refreshToken: ROTATED }) });

    it('revokes the token it deleted when a check rotated it during the disconnect', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      // The disconnect reads the row, then a check rotates the token before the delete.
      const { findUnique } = table.current!.delegate;
      const real = findUnique.getMockImplementation()!;
      findUnique.mockImplementationOnce(async (args) => {
        const row = await real(args);
        await store.fetchStoredTigerSnapshot(ALICE, keyring, rotating());
        return row;
      });
      const revoke = vi.fn(async () => true);
      expect(await store.deleteTigerCredential(ALICE, keyring, revoke)).toEqual({
        deleted: true,
        revoked: true,
      });
      expect(revoke.mock.calls).toEqual([[ROTATED]]);
      expect(tigerRow()).toBeUndefined();
    });

    it('revokes a rotated token that could not be saved', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      table.current!.delegate.updateMany.mockImplementationOnce(async () => {
        throw new Error(`database down ${ROTATED}`);
      });
      const tigerDeps = rotating();
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, tigerDeps)).toEqual({
        result: 'error',
      });
      expect(tigerDeps.revoke.mock.calls).toEqual([[ROTATED]]);
      expect(tigerDeps.connector.fetchSnapshot).not.toHaveBeenCalled();
    });
  });

  describe('saveTigerCredential', () => {
    it('seals the refresh token and the whole account id, and shows only the last 4', async () => {
      const status = await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      expect(status).toEqual({
        connector: 'tiger-oauth',
        accountIdLast4: '0001',
        expiresOn: '2026-12-29',
        lastResult: null,
        lastResultAt: null,
      });
      const row = tigerRow()!;
      expect(row).toMatchObject({ accountIdLast4: '0001', tokenLast4: '', queryId: null });
      const stored = inspect({ ...row, ciphertext: row.ciphertext.toString('latin1') });
      expect(stored).not.toContain(REFRESH);
      expect(stored).not.toContain(ACCOUNT);
      expect(inspect(status)).not.toContain(ACCOUNT);
      expect(await store.tigerCredentialStatus(ALICE)).toEqual(status);
      expect(await store.tigerCredentialStatus(BOB)).toBeNull();
    });

    it('refuses a reconnect for another account that ends in the same 4 characters', async () => {
      const revoke = vi.fn(async () => true);
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const before = tigerRow()!;
      expect(
        await store.saveTigerCredential(ALICE, tigerInput(ROTATED, '88880001'), keyring, revoke)
      ).toBe('account-changed');
      expect(tigerRow()!.iv.equals(before.iv)).toBe(true);
      expect(revoke).not.toHaveBeenCalled();
    });

    it('moves the reconnect-by date when Tiger states a lifetime and keeps the token', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const before = tigerRow()!;
      const tigerDeps = deps({
        refresh: async (refreshToken) => ({
          accessToken: ACCESS,
          refreshToken,
          refreshLifetimeMs: 20 * 86_400_000,
        }),
      });
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, tigerDeps)).toMatchObject({
        result: 'ok',
      });
      const after = tigerRow()!;
      expect(after.expiresAt).toEqual(new Date('2027-01-03T02:00:00.000Z'));
      expect(after.iv.equals(before.iv)).toBe(true);
      expect(after.lastResult).toBe('ok');
      expect(tigerDeps.revoke).not.toHaveBeenCalled();
    });

    it('revokes the refresh token a reconnect replaces, never the new one', async () => {
      const revoke = vi.fn(async () => true);
      await store.saveTigerCredential(ALICE, tigerInput(), keyring, revoke);
      expect(revoke).not.toHaveBeenCalled();
      await store.saveTigerCredential(ALICE, tigerInput(ROTATED), keyring, revoke);
      expect(revoke.mock.calls).toEqual([[REFRESH]]);
      // The same token again: nothing to revoke.
      await store.saveTigerCredential(ALICE, tigerInput(ROTATED), keyring, revoke);
      expect(revoke).toHaveBeenCalledTimes(1);
      // A revocation that fails never fails the save.
      revoke.mockRejectedValueOnce(new Error(`Tiger said ${ROTATED}`));
      await expect(
        store.saveTigerCredential(ALICE, tigerInput(), keyring, revoke)
      ).resolves.toMatchObject({ accountIdLast4: '0001' });
    });

    it('lets a reconnect replace the token for the same account and clear the last result', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      await store.fetchStoredTigerSnapshot(ALICE, keyring, deps());
      const before = tigerRow()!;
      expect(before.lastResult).toBe('ok');
      expect(await store.saveTigerCredential(ALICE, tigerInput(ROTATED), keyring)).toMatchObject({
        accountIdLast4: '0001',
        lastResult: null,
      });
      const after = tigerRow()!;
      expect(after.iv.equals(before.iv)).toBe(false);
      expect(after.createdAt).toEqual(before.createdAt);
      const refresh = vi.fn(async (token: string) => ({
        accessToken: ACCESS,
        refreshToken: token,
      }));
      await store.fetchStoredTigerSnapshot(ALICE, keyring, deps({ refresh }));
      expect(refresh).toHaveBeenCalledWith(ROTATED);
    });

    it('refuses a login for another account and changes nothing', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const before = { ...tigerRow()! };
      expect(await store.saveTigerCredential(ALICE, tigerInput(ROTATED, '99990002'), keyring)).toBe(
        'account-changed'
      );
      expect(tigerRow()).toEqual(before);
    });

    it('keeps Tiger and IBKR Flex rows apart', async () => {
      await store.saveIbkrFlexCredential(ALICE, input(), keyring);
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      expect(await store.deleteIbkrFlexCredential(ALICE)).toBe(true);
      expect(await store.tigerCredentialStatus(ALICE)).not.toBeNull();
      expect(await store.ibkrFlexCredentialStatus(ALICE)).toBeNull();
    });
  });

  describe('fetchStoredTigerSnapshot', () => {
    it('refreshes, then reads the saved account with the access token', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const d = deps();
      const outcome = await store.fetchStoredTigerSnapshot(ALICE, keyring, d);
      expect(d.refresh).toHaveBeenCalledWith(REFRESH);
      expect(d.connector.fetchSnapshot).toHaveBeenCalledWith({
        accessToken: ACCESS,
        account: ACCOUNT,
      });
      expect(outcome).toEqual({
        result: 'ok',
        snapshot: tigerSnapshot('0001'),
        connectedAt: tigerRow()!.createdAt,
      });
      expect(tigerRow()).toMatchObject({ lastResult: 'ok', accountIdLast4: '0001' });
      expect(d.revoke).not.toHaveBeenCalled();
    });

    it('returns null when the user has no Tiger credential', async () => {
      await store.saveIbkrFlexCredential(ALICE, input(), keyring);
      const d = deps();
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toBeNull();
      expect(d.refresh).not.toHaveBeenCalled();
    });

    it('saves the refresh token Tiger issued in its place before reading', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const firstIv = Buffer.from(tigerRow()!.iv);
      const order: string[] = [];
      const d = deps({
        refresh: vi.fn(async () => ({
          accessToken: ACCESS,
          refreshToken: ROTATED,
          refreshLifetimeMs: 86_400_000,
        })),
      });
      d.connector.fetchSnapshot.mockImplementationOnce(async () => {
        order.push(tigerRow()!.iv.equals(firstIv) ? 'read before save' : 'read after save');
        return tigerSnapshot('0001');
      });
      expect((await store.fetchStoredTigerSnapshot(ALICE, keyring, d))?.result).toBe('ok');
      expect(order).toEqual(['read after save']);
      expect(tigerRow()).toMatchObject({
        lastResult: 'ok',
        expiresAt: new Date('2026-12-15T02:00:00.000Z'),
      });
      // The next fetch uses the new refresh token.
      const next = deps();
      await store.fetchStoredTigerSnapshot(ALICE, keyring, next);
      expect(next.refresh).toHaveBeenCalledWith(ROTATED);
    });

    it('keeps the reconnect-by date when Tiger states no lifetime', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const d = deps({
        refresh: vi.fn(async () => ({ accessToken: ACCESS, refreshToken: ROTATED })),
      });
      await store.fetchStoredTigerSnapshot(ALICE, keyring, d);
      expect(tigerRow()!.expiresAt).toEqual(EXPIRES);
    });

    it('revokes a replaced token it cannot save after a disconnect', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const d = deps({
        refresh: vi.fn(async () => {
          await store.deleteTigerCredential(ALICE, keyring, async () => true);
          return { accessToken: ACCESS, refreshToken: ROTATED };
        }),
      });
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toBeNull();
      expect(d.revoke).toHaveBeenCalledWith(ROTATED);
      expect(d.connector.fetchSnapshot).not.toHaveBeenCalled();
      expect(tigerRow()).toBeUndefined();
    });

    it('drops the result of a fetch that a reconnect overtook', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const d = deps();
      d.connector.fetchSnapshot.mockImplementationOnce(async () => {
        await store.saveTigerCredential(ALICE, tigerInput(ROTATED), keyring);
        return tigerSnapshot('0001');
      });
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toBeNull();
      expect(tigerRow()!.lastResult).toBeNull();
    });

    it.each([
      ['an ended grant', new TigerOAuthError('token-expired', 'fixed', 409), 'token-expired'],
      ['a refused holding', new TigerOAuthError('unsupported', 'fixed', 422), 'unsupported'],
      ['an unexpected error', new Error(`boom ${REFRESH}`), 'error'],
    ])('records a fixed code after %s', async (_label, error, result) => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const d = deps({ refresh: vi.fn().mockRejectedValue(error) });
      expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toEqual({ result });
      expect(tigerRow()).toMatchObject({ lastResult: result, accountIdLast4: '0001' });
    });

    it('refuses a snapshot from another account, or from none', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      for (const [accountRef, result] of [
        ['9999', 'account-changed'],
        [undefined, 'rejected'],
      ] as const) {
        const d = deps();
        d.connector.fetchSnapshot.mockResolvedValueOnce(tigerSnapshot(accountRef));
        expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toEqual({ result });
        expect(tigerRow()).toMatchObject({ lastResult: result, accountIdLast4: '0001' });
      }
    });

    it('cannot open a Tiger secret copied from another user, or an IBKR one', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      await store.saveTigerCredential(BOB, tigerInput(ROTATED), keyring);
      await store.saveIbkrFlexCredential(ALICE, input(), keyring);
      for (const source of [tigerRow(BOB)!, table.current!.row(ALICE)!]) {
        table.current!.set({ ...tigerRow()!, ciphertext: source.ciphertext, iv: source.iv });
        const d = deps();
        expect(await store.fetchStoredTigerSnapshot(ALICE, keyring, d)).toEqual({
          result: 'unreadable',
        });
        expect(d.refresh).not.toHaveBeenCalled();
      }
    });
  });

  describe('deleteTigerCredential', () => {
    it('deletes the row first, then revokes the saved refresh token', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      await store.saveTigerCredential(BOB, tigerInput(ROTATED), keyring);
      const revoke = vi.fn(async () => {
        expect(tigerRow()).toBeUndefined();
        return true;
      });
      expect(await store.deleteTigerCredential(ALICE, keyring, revoke)).toEqual({
        deleted: true,
        revoked: true,
      });
      expect(revoke).toHaveBeenCalledWith(REFRESH);
      expect(tigerRow(BOB)).toBeDefined();
    });

    it('still deletes when Tiger does not confirm, or the secret cannot be read', async () => {
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const failing = vi.fn().mockRejectedValue(new Error(REFRESH));
      expect(await store.deleteTigerCredential(ALICE, keyring, failing)).toEqual({
        deleted: true,
        revoked: false,
      });
      await store.saveTigerCredential(ALICE, tigerInput(), keyring);
      const revoke = vi.fn(async () => true);
      expect(await store.deleteTigerCredential(ALICE, newKeyring(), revoke)).toEqual({
        deleted: true,
        revoked: false,
      });
      expect(revoke).not.toHaveBeenCalled();
      expect(tigerRow()).toBeUndefined();
    });

    it('answers that nothing was deleted when there is no row', async () => {
      const revoke = vi.fn(async () => true);
      expect(await store.deleteTigerCredential(ALICE, keyring, revoke)).toEqual({
        deleted: false,
        revoked: false,
      });
      expect(revoke).not.toHaveBeenCalled();
    });
  });
});
