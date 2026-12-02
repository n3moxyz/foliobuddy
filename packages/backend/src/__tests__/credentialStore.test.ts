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
