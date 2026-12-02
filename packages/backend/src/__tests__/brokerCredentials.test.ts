import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { brokerKeyring } from '../services/brokers/credentialCrypto.js';
import { applySandboxEnv } from '../scripts/sandbox/config.js';

/**
 * Doors that must never reach broker credentials: the agent API (AGENT_API_KEY), admin
 * routes, the dev demo and the sandbox. Source checks, so a new caller fails here first.
 */

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const FRONTEND_DEMO = join(SRC, '../../frontend/src/dev');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.(ts|tsx|mjs|js)$/.test(name) ? [path] : [];
  });
}
const relativeTo = (path: string) => relative(SRC, path).split(sep).join('/');
const read = (path: string) => readFileSync(path, 'utf8');

describe('broker credential boundary', () => {
  const files = sourceFiles(SRC);

  it('lets only the credential store name the table', () => {
    expect(files.length).toBeGreaterThan(50);
    const readers = files.filter((file) => /brokerCredential/i.test(read(file))).map(relativeTo);
    expect(readers).toEqual(['services/brokers/credentialStore.ts']);
  });

  it('decrypts only in the credential store', () => {
    const callers = files.filter((file) => /openBrokerSecret\(/.test(read(file))).map(relativeTo);
    expect(callers.sort()).toEqual([
      'services/brokers/credentialCrypto.ts', // the definition
      'services/brokers/credentialStore.ts',
    ]);
  });

  it('mounts broker routes behind Clerk sign-in only, never the agent key', () => {
    const index = read(join(SRC, 'index.ts'));
    const mounts = index.split('\n').filter((line) => line.includes('brokersRouter)'));
    expect(mounts).toEqual(["v1Router.use('/brokers', ensureUser, brokersRouter);"]);
    // The broker handler must run first: the shared one logs messages and reports to Sentry,
    // and a body-parser message quotes the request body.
    const brokerHandler = index.indexOf("app.use('/api/v1/brokers', brokersErrorHandler);");
    expect(brokerHandler).toBeGreaterThan(-1);
    expect(index.indexOf('app.use(errorHandler);')).toBeGreaterThan(brokerHandler);
    for (const file of ['routes/agent.ts', 'middleware/agentAuth.ts'])
      expect(read(join(SRC, file)), file).not.toMatch(/brokers\/|credential/i);
  });

  it('turns broker connections off in the sandbox, even with a key in .env', () => {
    const env: NodeJS.ProcessEnv = { BROKER_TOKEN_KEY: randomBytes(32).toString('base64') };
    expect(brokerKeyring(env)).not.toBeNull();
    applySandboxEnv(env, 'http://localhost:4100');
    expect(brokerKeyring(env)).toBeNull();
  });

  it('gives the dev demo no broker routes', () => {
    const demo = sourceFiles(FRONTEND_DEMO);
    expect(demo.length).toBeGreaterThan(0);
    for (const file of demo) expect(read(file), file).not.toMatch(/\/brokers|credential/i);
  });
});
