import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestApp } from '../helpers/createTestApp.js';

/**
 * Server-side input checks that a browser form never exercises.
 * Each request must fail validation before any database call.
 */
const databaseCalls = vi.fn();
const modelProxy = new Proxy(
  {},
  {
    get:
      (_target, method) =>
      (...args: unknown[]) => {
        databaseCalls(method, ...args);
        return Promise.resolve(null);
      },
  }
);
const mockPrisma = new Proxy(
  {},
  {
    get: (_target, model) => {
      if (model === 'then') return undefined;
      if (model === '$transaction') {
        return (work: (tx: unknown) => unknown) => {
          databaseCalls('$transaction');
          return work(mockPrisma);
        };
      }
      return modelProxy;
    },
  }
);

vi.mock('../../lib/prisma.js', () => ({ prisma: mockPrisma, basePrisma: mockPrisma }));
vi.mock('../../lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  initSentry: vi.fn(),
}));
vi.mock('../../lib/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const [assets, trades, positions, investors, snapshots] = await Promise.all([
  import('../../routes/assets.js'),
  import('../../routes/trades.js'),
  import('../../routes/positions.js'),
  import('../../routes/investors.js'),
  import('../../routes/snapshots.js'),
]);
const apps = {
  assets: createTestApp(assets.default, '/api/assets'),
  trades: createTestApp(trades.default, '/api/trades'),
  positions: createTestApp(positions.default, '/api/positions'),
  investors: createTestApp(investors.default, '/api/investors'),
  snapshots: createTestApp(snapshots.default, '/api/snapshots'),
};

function postRaw(app: keyof typeof apps, path: string, json: string) {
  return request(apps[app]).post(path).set('Content-Type', 'application/json').send(json);
}

beforeEach(() => {
  databaseCalls.mockClear();
});

describe('factsheet links on shared unit-trust rows', () => {
  const fund = { symbol: 'XSSFUND', name: 'XSS Fund', nativeCurrency: 'SGD' };

  it.each([
    'javascript:alert(document.domain)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    `https://example.com/${'a'.repeat(2100)}`,
  ])('rejects %s', async (factsheetUrl) => {
    const res = await request(apps.assets)
      .post('/api/assets/unit-trust')
      .send({ ...fund, factsheetUrl });

    expect(res.status).toBe(400);
    expect(databaseCalls).not.toHaveBeenCalled();
  });

  it('still accepts an https link', async () => {
    const res = await request(apps.assets)
      .post('/api/assets/unit-trust')
      .send({ ...fund, factsheetUrl: 'https://example.com/factsheet.pdf' });

    // Validation passed: the handler went on to look the fund up.
    expect(res.status).not.toBe(400);
    expect(databaseCalls).toHaveBeenCalled();
  });
});

describe('numbers that overflow to Infinity (JSON 1e999)', () => {
  const trade =
    '"assetId":"a1","direction":"LONG","entryDate":"2026-01-02T00:00:00.000Z","status":"OPEN"';

  it.each([
    ['trade quantity', 'trades', '/api/trades', `{${trade},"entryPrice":10,"quantity":1e999}`],
    ['trade entry price', 'trades', '/api/trades', `{${trade},"entryPrice":1e999,"quantity":1}`],
    [
      'trade funding cost',
      'trades',
      '/api/trades',
      `{${trade},"entryPrice":10,"quantity":1,"fundingCost":1e999}`,
    ],
    [
      'position quantity',
      'positions',
      '/api/positions',
      '{"assetId":"a1","quantity":1e999,"avgCostUsd":1}',
    ],
    [
      'position average cost',
      'positions',
      '/api/positions',
      '{"assetId":"a1","quantity":1,"avgCostUsd":1e999}',
    ],
    [
      'investor capital',
      'investors',
      '/api/investors',
      '{"name":"Inf","stakePercentage":1,"initialCapital":1e999}',
    ],
    [
      'manual snapshot value',
      'snapshots',
      '/api/snapshots',
      '{"manual":true,"timestamp":"2026-01-02T00:00:00.000Z","snapshotType":"DAILY","totalValueUsd":1e999}',
    ],
    [
      'catalog price',
      'assets',
      '/api/assets',
      '{"symbol":"INF","name":"Infinite","category":"LIQUID_CRYPTO","currentPriceUsd":1e999}',
    ],
  ] as const)('rejects an infinite %s', async (_label, app, path, json) => {
    const res = await postRaw(app, path, json);

    expect(res.status).toBe(400);
    expect(databaseCalls).not.toHaveBeenCalled();
  });

  it.each([
    ['zero trade quantity', 'trades', '/api/trades', `{${trade},"entryPrice":10,"quantity":0}`],
    [
      'negative trade quantity',
      'trades',
      '/api/trades',
      `{${trade},"entryPrice":10,"quantity":-1}`,
    ],
    ['negative entry price', 'trades', '/api/trades', `{${trade},"entryPrice":-10,"quantity":1}`],
    ['zero position quantity', 'positions', '/api/positions', '{"assetId":"a1","quantity":0}'],
    [
      'negative position cost',
      'positions',
      '/api/positions',
      '{"assetId":"a1","quantity":1,"avgCostUsd":-1}',
    ],
  ] as const)('rejects a %s', async (_label, app, path, json) => {
    const res = await postRaw(app, path, json);

    expect(res.status).toBe(400);
    expect(databaseCalls).not.toHaveBeenCalled();
  });
});
