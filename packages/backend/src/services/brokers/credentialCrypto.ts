import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { logger } from '../../lib/logger.js';
import { AppError } from '../../middleware/errorHandler.js';

/**
 * Encryption at rest for broker credentials: AES-256-GCM.
 *
 * - Key: `BROKER_TOKEN_KEY`, 32 random bytes in standard base64 (`openssl rand -base64 32`).
 *   It lives only in the server environment, never in the repo, the database or a log.
 *   A missing or malformed key turns broker connections off. It never stops the server.
 * - IV: 12 random bytes, new for every encryption.
 * - Associated data: the user id, the connector and the key version. GCM authenticates them,
 *   so a ciphertext copied to another user's row or another connector fails to decrypt.
 * - Stored ciphertext: the encrypted bytes followed by the 16-byte GCM tag.
 *
 * Key rotation: every row records `keyVersion`. To rotate, add the new key as the next
 * version, re-encrypt each row (open with the old key, seal with the new one), then remove
 * the old key. A row whose version has no key fails closed, and its owner saves it again.
 */

export const BROKER_TOKEN_KEY_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALGORITHM = 'aes-256-gcm';
const AAD_LABEL = 'foliobuddy/broker-credential';

export interface BrokerKeyring {
  version: number;
  key: Buffer;
}

/** The row a sealed secret belongs to. Bound into the ciphertext as associated data. */
export interface CredentialBinding {
  userId: string;
  connector: string;
}

export interface SealedSecret {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  keyVersion: number;
}

// Exactly 32 bytes in canonical standard base64: 43 characters plus one "=".
const keySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9+/]{43}=$/)
  .refine((value) => Buffer.from(value, 'base64').toString('base64') === value)
  .transform((value) => Buffer.from(value, 'base64'))
  .refine((key) => key.length === KEY_BYTES)
  // One repeated byte is a placeholder, not a random key.
  .refine((key) => key.some((byte) => byte !== key[0]));

type KeyState = { keyring: BrokerKeyring } | { problem: 'missing' | 'malformed' };

function readKey(env: NodeJS.ProcessEnv): KeyState {
  const raw = env.BROKER_TOKEN_KEY;
  if (raw === undefined || raw.trim() === '') return { problem: 'missing' };
  const parsed = keySchema.safeParse(raw);
  if (!parsed.success) return { problem: 'malformed' };
  return { keyring: { version: BROKER_TOKEN_KEY_VERSION, key: parsed.data } };
}

/** The current key, or null when broker connections are off. */
export function brokerKeyring(env: NodeJS.ProcessEnv = process.env): BrokerKeyring | null {
  const state = readKey(env);
  return 'keyring' in state ? state.keyring : null;
}

/** Boot check. Logs fixed text only: never the key or any part of it. */
export function checkBrokerTokenKey(env: NodeJS.ProcessEnv = process.env): void {
  const state = readKey(env);
  if ('keyring' in state) {
    logger.info('Broker connections are on.');
  } else if (state.problem === 'malformed') {
    logger.warn('BROKER_TOKEN_KEY is not 32 random bytes in base64. Broker connections are off.');
  } else if (env.NODE_ENV === 'production') {
    logger.warn('BROKER_TOKEN_KEY is not set. Broker connections are off.');
  } else {
    logger.info('BROKER_TOKEN_KEY is not set. Broker connections are off.');
  }
}

/** A sealed secret that cannot be opened: wrong key, key version, row or a damaged value. */
export class BrokerSecretUnreadableError extends AppError {
  constructor() {
    super('FolioBuddy cannot read the saved broker credential. Save it again.', 409);
    this.name = 'BrokerSecretUnreadableError';
  }
}

function associatedData(binding: CredentialBinding, keyVersion: number): Buffer {
  // A JSON array keeps the fields apart: no user id can pass for another field.
  return Buffer.from(
    JSON.stringify([AAD_LABEL, keyVersion, binding.userId, binding.connector]),
    'utf8'
  );
}

export function sealBrokerSecret(
  keyring: BrokerKeyring,
  binding: CredentialBinding,
  plaintext: string
): SealedSecret {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyring.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(binding, keyring.version));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: Buffer.concat([body, cipher.getAuthTag()]),
    iv,
    keyVersion: keyring.version,
  };
}

/** Opens a sealed secret, or throws {@link BrokerSecretUnreadableError}. Never partial. */
export function openBrokerSecret(
  keyring: BrokerKeyring,
  binding: CredentialBinding,
  sealed: SealedSecret
): string {
  const iv = Buffer.from(sealed.iv);
  const data = Buffer.from(sealed.ciphertext);
  if (sealed.keyVersion !== keyring.version || iv.length !== IV_BYTES || data.length <= TAG_BYTES)
    throw new BrokerSecretUnreadableError();
  try {
    const decipher = createDecipheriv(ALGORITHM, keyring.key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(binding, sealed.keyVersion));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const plain = Buffer.concat([
      decipher.update(data.subarray(0, data.length - TAG_BYTES)),
      decipher.final(), // throws unless the tag, key, IV and associated data all match
    ]);
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    // Drop the cause: it adds nothing, and nothing about a secret should travel.
    throw new BrokerSecretUnreadableError();
  }
}
