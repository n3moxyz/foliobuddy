import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger }));

const {
  BROKER_TOKEN_KEY_VERSION,
  BrokerSecretUnreadableError,
  brokerKeyring,
  checkBrokerTokenKey,
  openBrokerSecret,
  sealBrokerSecret,
} = await import('../services/brokers/credentialCrypto.js');

// Fictional token. Distinctive, so a leak anywhere is easy to find.
const TOKEN = 'faketoken1234567890abcdef';
const ALICE = { userId: 'user-alice', connector: 'ibkr-flex' };
const BOB = { userId: 'user-bob', connector: 'ibkr-flex' };

const newKey = () => randomBytes(32).toString('base64');
const keyringOf = (key: string) => {
  const keyring = brokerKeyring({ BROKER_TOKEN_KEY: key });
  if (!keyring) throw new Error('test key rejected');
  return keyring;
};

describe('BROKER_TOKEN_KEY', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accepts 32 random bytes in base64, with a trailing newline', () => {
    const key = newKey();
    expect(brokerKeyring({ BROKER_TOKEN_KEY: key })).toEqual({
      version: BROKER_TOKEN_KEY_VERSION,
      key: Buffer.from(key, 'base64'),
    });
    expect(brokerKeyring({ BROKER_TOKEN_KEY: `${key}\n` })).not.toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too short (16 bytes)', randomBytes(16).toString('base64')],
    ['too long (48 bytes)', randomBytes(48).toString('base64')],
    ['hex instead of base64', randomBytes(32).toString('hex')],
    ['base64url', randomBytes(32).toString('base64url')],
    ['non-canonical padding bits', `${newKey().slice(0, 42)}B=`],
    ['a repeated-byte placeholder', Buffer.alloc(32, 7).toString('base64')],
    ['a human password', 'correct horse battery staple'],
  ])('turns broker connections off when the key is %s', (_label, key) => {
    const env = key === undefined ? {} : { BROKER_TOKEN_KEY: key };
    expect(brokerKeyring(env)).toBeNull();
  });

  it('warns at boot without echoing a malformed key', () => {
    const almost = `${newKey().slice(0, 43)}`; // one character short
    checkBrokerTokenKey({ BROKER_TOKEN_KEY: almost, NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledWith(
      'BROKER_TOKEN_KEY is not 32 random bytes in base64. Broker connections are off.'
    );
    expect(inspect([logger.warn.mock.calls, logger.info.mock.calls])).not.toContain(almost);
  });

  it('warns in production and only informs in development when the key is missing', () => {
    checkBrokerTokenKey({ NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledWith(
      'BROKER_TOKEN_KEY is not set. Broker connections are off.'
    );
    vi.clearAllMocks();
    checkBrokerTokenKey({ NODE_ENV: 'development' });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      'BROKER_TOKEN_KEY is not set. Broker connections are off.'
    );
  });

  it('never logs a valid key', () => {
    const key = newKey();
    checkBrokerTokenKey({ BROKER_TOKEN_KEY: key, NODE_ENV: 'production' });
    expect(logger.info).toHaveBeenCalledWith('Broker connections are on.');
    const logged = inspect(Object.values(logger).map((fn) => fn.mock.calls));
    expect(logged).not.toContain(key);
    expect(logged).not.toContain(key.slice(0, 8));
  });
});

describe('sealBrokerSecret / openBrokerSecret', () => {
  const keyring = keyringOf(newKey());

  it('round-trips a token without storing it in the clear', () => {
    const sealed = sealBrokerSecret(keyring, ALICE, TOKEN);
    expect(sealed.iv).toHaveLength(12);
    expect(sealed.keyVersion).toBe(BROKER_TOKEN_KEY_VERSION);
    expect(sealed.ciphertext).toHaveLength(TOKEN.length + 16);
    expect(Buffer.from(sealed.ciphertext).toString('latin1')).not.toContain(TOKEN);
    expect(openBrokerSecret(keyring, ALICE, sealed)).toBe(TOKEN);
  });

  it('uses a new random IV for every value', () => {
    const first = sealBrokerSecret(keyring, ALICE, TOKEN);
    const second = sealBrokerSecret(keyring, ALICE, TOKEN);
    expect(Buffer.from(first.iv).equals(Buffer.from(second.iv))).toBe(false);
    expect(Buffer.from(first.ciphertext).equals(Buffer.from(second.ciphertext))).toBe(false);
  });

  const failures: Array<[string, () => string]> = [
    [
      'a ciphertext copied to another user',
      () => openBrokerSecret(keyring, BOB, sealBrokerSecret(keyring, ALICE, TOKEN)),
    ],
    [
      'a ciphertext copied to another connector',
      () =>
        openBrokerSecret(
          keyring,
          { ...ALICE, connector: 'tiger-oauth' },
          sealBrokerSecret(keyring, ALICE, TOKEN)
        ),
    ],
    [
      'a wrong key',
      () => openBrokerSecret(keyringOf(newKey()), ALICE, sealBrokerSecret(keyring, ALICE, TOKEN)),
    ],
    [
      'a row labelled with another key version',
      () =>
        openBrokerSecret(keyring, ALICE, {
          ...sealBrokerSecret(keyring, ALICE, TOKEN),
          keyVersion: BROKER_TOKEN_KEY_VERSION + 1,
        }),
    ],
    [
      'the same key under another version',
      () =>
        openBrokerSecret(
          { ...keyring, version: BROKER_TOKEN_KEY_VERSION + 1 },
          ALICE,
          sealBrokerSecret(keyring, ALICE, TOKEN)
        ),
    ],
    [
      'a changed ciphertext byte',
      () => {
        const sealed = sealBrokerSecret(keyring, ALICE, TOKEN);
        const ciphertext = Buffer.from(sealed.ciphertext);
        ciphertext[0] ^= 1;
        return openBrokerSecret(keyring, ALICE, { ...sealed, ciphertext });
      },
    ],
    [
      'a changed auth tag',
      () => {
        const sealed = sealBrokerSecret(keyring, ALICE, TOKEN);
        const ciphertext = Buffer.from(sealed.ciphertext);
        ciphertext[ciphertext.length - 1] ^= 1;
        return openBrokerSecret(keyring, ALICE, { ...sealed, ciphertext });
      },
    ],
    [
      'another IV',
      () =>
        openBrokerSecret(keyring, ALICE, {
          ...sealBrokerSecret(keyring, ALICE, TOKEN),
          iv: randomBytes(12),
        }),
    ],
    [
      'a short IV',
      () =>
        openBrokerSecret(keyring, ALICE, {
          ...sealBrokerSecret(keyring, ALICE, TOKEN),
          iv: randomBytes(8),
        }),
    ],
    [
      'a ciphertext cut to its tag',
      () => {
        const sealed = sealBrokerSecret(keyring, ALICE, TOKEN);
        return openBrokerSecret(keyring, ALICE, {
          ...sealed,
          ciphertext: Buffer.from(sealed.ciphertext).subarray(-16),
        });
      },
    ],
  ];

  it.each(failures)('fails closed on %s, with fixed text', (_label, open) => {
    let caught: unknown;
    try {
      open();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BrokerSecretUnreadableError);
    const error = caught as Error;
    expect(error.message).toBe(
      'FolioBuddy cannot read the saved broker credential. Save it again.'
    );
    expect(error.cause).toBeUndefined();
    expect(inspect(error)).not.toContain(TOKEN);
  });
});
