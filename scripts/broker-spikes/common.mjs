// Shared helpers for the Phase 0 broker spikes (docs/plans/2026-12-01-read-only-broker-connectors.md).
// Credentials and raw broker data stay in a private directory outside the repo. Never print secrets.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PRIVATE_DIR =
  process.env.FOLIOBUDDY_SPIKE_DIR ?? join(homedir(), '.foliobuddy', 'broker-spikes');
export const USER_AGENT = 'FolioBuddy-broker-spike/0.1';

export function ensurePrivateDir() {
  mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  chmodSync(PRIVATE_DIR, 0o700);
  return PRIVATE_DIR;
}

function requireOwnerOnly(file) {
  if ((statSync(file).mode & 0o077) !== 0) {
    throw new Error(`${file} must be readable only by you. Run: chmod 600 "${file}"`);
  }
}

/** Reads KEY=value lines from credentials.env in the private directory. */
export function loadCredentials() {
  const file = join(PRIVATE_DIR, 'credentials.env');
  if (!existsSync(file)) return {};
  requireOwnerOnly(file);
  const values = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
    if (/^[A-Z0-9_]+$/.test(key)) values[key] = value;
  }
  return values;
}

export function readPrivateJson(name) {
  const file = join(PRIVATE_DIR, name);
  if (!existsSync(file)) return undefined;
  requireOwnerOnly(file);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function writePrivate(name, content) {
  ensurePrivateDir();
  const file = join(PRIVATE_DIR, name);
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

export function removePrivate(name) {
  rmSync(join(PRIVATE_DIR, name), { force: true });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Runs main() and prints only the error message, so no stack or URL with a secret leaks. */
export function run(main) {
  main().catch((error) => {
    process.stderr.write(`Stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}

/** Prints one line to stdout. These are local CLI spikes, not production code. */
export const say = (line = '') => process.stdout.write(`${line}\n`);
