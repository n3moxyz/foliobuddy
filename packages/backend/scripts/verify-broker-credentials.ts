/** Real PostgreSQL check of broker credential storage. Fictional local data only. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { prisma, basePrisma } from '../src/lib/prisma.js';
import { brokerKeyring } from '../src/services/brokers/credentialCrypto.js';
import {
  deleteIbkrFlexCredential,
  fetchStoredIbkrFlexSnapshot,
  ibkrFlexCredentialStatus,
  saveIbkrFlexCredential,
} from '../src/services/brokers/credentialStore.js';
import type { BrokerSnapshot } from '../src/services/brokers/snapshot.js';

const url = new URL(process.env.DATABASE_URL ?? '');
assert(
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    url.pathname.slice(1) === 'foliobuddy_nav_test',
  'Broker credential verification requires an isolated local test database'
);

const prefix = `broker-credential-test-${randomUUID()}`;
const alice = `${prefix}-alice`;
const bob = `${prefix}-bob`;
// Fictional tokens, distinctive so a plaintext copy is easy to spot.
const TOKEN = 'faketoken1234567890abcdef';
const BOB_TOKEN = 'bobtoken0987654321zyxwvu';
const keyring = brokerKeyring({ BROKER_TOKEN_KEY: randomBytes(32).toString('base64') });
assert(keyring, 'test key rejected');
const input = (token: string) => ({
  token,
  queryId: '1234567',
  expiresAt: new Date('2027-03-01T00:00:00.000Z'),
});
const snapshot = (accountRef: string) => ({ accountRef }) as BrokerSnapshot;
const connector = (fetch: (credential: { token: string }) => Promise<BrokerSnapshot>) => ({
  source: 'ibkr-flex' as const,
  fetchSnapshot: fetch,
});
const rawRow = (userId: string) =>
  prisma.brokerCredential.findUniqueOrThrow({
    where: { userId_connector: { userId, connector: 'ibkr-flex' } },
  });

try {
  for (const id of [alice, bob])
    await prisma.user.create({ data: { id, email: `${id}@example.invalid` } });

  // Saved as BYTEA ciphertext with a 12-byte IV, never as plaintext.
  await saveIbkrFlexCredential(alice, input(TOKEN), keyring);
  const saved = await rawRow(alice);
  assert.equal(saved.iv.length, 12);
  assert.equal(saved.ciphertext.length, TOKEN.length + 16);
  assert(!Buffer.from(saved.ciphertext).toString('latin1').includes(TOKEN));
  assert.equal(saved.tokenLast4, 'cdef');

  // A fetch decrypts the token, binds the account, and records the result on the same row.
  let seen = '';
  const ok = await fetchStoredIbkrFlexSnapshot(
    alice,
    keyring,
    connector(async ({ token }) => ((seen = token), snapshot('0000')))
  );
  assert.equal(seen, TOKEN);
  assert.equal(ok?.result, 'ok');
  const bound = await ibkrFlexCredentialStatus(alice);
  assert.equal(bound?.accountIdLast4, '0000');
  assert.equal(bound?.lastResult, 'ok');

  // Another account is refused, and the binding stays.
  const moved = await fetchStoredIbkrFlexSnapshot(
    alice,
    keyring,
    connector(async () => snapshot('9999'))
  );
  assert.deepEqual(moved, { result: 'account-changed' });
  assert.equal((await ibkrFlexCredentialStatus(alice))?.accountIdLast4, '0000');

  // A token saved again during a fetch wins: the IV comparison drops the stale result.
  const stale = await fetchStoredIbkrFlexSnapshot(
    alice,
    keyring,
    connector(async () => {
      await saveIbkrFlexCredential(alice, input(TOKEN), keyring);
      return snapshot('0000');
    })
  );
  assert.equal(stale, null);
  assert.equal((await ibkrFlexCredentialStatus(alice))?.lastResult, null);

  // Alice's ciphertext copied into Bob's row does not decrypt, and the broker is never called.
  await saveIbkrFlexCredential(bob, input(BOB_TOKEN), keyring);
  const source = await rawRow(alice);
  await prisma.brokerCredential.update({
    where: { userId_connector: { userId: bob, connector: 'ibkr-flex' } },
    data: { ciphertext: source.ciphertext, iv: source.iv, keyVersion: source.keyVersion },
  });
  let called = false;
  const copied = await fetchStoredIbkrFlexSnapshot(
    bob,
    keyring,
    connector(async () => ((called = true), snapshot('0000')))
  );
  assert.deepEqual(copied, { result: 'unreadable' });
  assert.equal(called, false);

  // Disconnect removes one user's row only. Deleting a user removes theirs.
  assert.equal(await deleteIbkrFlexCredential(bob), true);
  assert.equal(await ibkrFlexCredentialStatus(bob), null);
  assert.notEqual(await ibkrFlexCredentialStatus(alice), null);
  await prisma.user.delete({ where: { id: alice } });
  assert.equal(await prisma.brokerCredential.count({ where: { userId: alice } }), 0);

  process.stdout.write(
    'Broker credentials: BYTEA ciphertext, decrypt-on-fetch, account binding, stale-result drop, copied-ciphertext refusal, disconnect and cascade verified.\n'
  );
} finally {
  await prisma.user.deleteMany({ where: { id: { startsWith: prefix } } });
  await basePrisma.$disconnect();
}
