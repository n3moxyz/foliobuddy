import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The real Sentry SDK, set up by initSentry(). Only the transport is swapped, so each
 * event stays in this file. A control route shows that Sentry does keep request
 * bodies, so the broker check cannot pass by accident.
 */

const sent = vi.hoisted(() => [] as string[]);

vi.mock('@sentry/node', async (importOriginal) => {
  const real = await importOriginal<typeof import('@sentry/node')>();
  return {
    ...real,
    init: (options: Parameters<typeof real.init>[0]) =>
      real.init({
        ...options,
        transport: () => ({
          send: async (envelope) => {
            sent.push(JSON.stringify(envelope));
            return {};
          },
          flush: async () => true,
        }),
      }),
  };
});
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const Sentry = await import('@sentry/node');
const { initSentry } = await import('../lib/sentry.js');

// Fictional, distinctive values, so a copy is easy to spot.
const TOKEN = 'faketoken1234567890abcdef';
const CONTROL = 'controlbody0987654321zyxwvu';

vi.stubEnv('SENTRY_DSN', 'https://public@example.ingest.sentry.io/1');
initSentry();
vi.unstubAllEnvs();

const app = express();
app.use(express.json());
// Both routes report a failure after reading the body, as an unexpected 500 would.
app.put(['/api/v1/brokers/ibkr-flex', '/api/v1/positions/p1'], (_req, res) => {
  Sentry.captureException(new Error('test failure'));
  res.status(500).end();
});

async function eventsFor(path: string, body: object): Promise<string> {
  await request(app).put(path).send(body).expect(500);
  await Sentry.flush(2000);
  return sent.join('\n');
}

describe('Sentry request bodies (real SDK)', () => {
  beforeEach(() => {
    sent.length = 0;
  });
  afterAll(() => Sentry.close());

  it('keeps the body of an ordinary request, so the check below means something', async () => {
    const events = await eventsFor('/api/v1/positions/p1', { note: CONTROL });
    expect(events).toContain('test failure');
    expect(events).toContain(CONTROL);
  });

  it('never sends a broker credential body to Sentry', async () => {
    const events = await eventsFor('/api/v1/brokers/ibkr-flex', {
      token: TOKEN,
      queryId: '1234567',
      expiresOn: '2027-03-01',
    });
    expect(events).toContain('test failure');
    expect(events).not.toContain(TOKEN.slice(0, -4));
  });
});
