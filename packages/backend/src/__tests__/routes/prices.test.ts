import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestApp } from '../helpers/createTestApp.js';

const mockPrisma = {
  asset: { findMany: vi.fn() },
  user: { findUnique: vi.fn(), create: vi.fn() },
  priceHistory: { findMany: vi.fn() },
};

const mockPriceService = {
  getAssetHistory: vi.fn(),
  refreshAllPrices: vi.fn(),
  updatePositionValues: vi.fn(),
};

vi.mock('../../lib/prisma.js', () => ({ prisma: mockPrisma }));
// The real sign-in middleware runs. Only Clerk's token check is replaced.
const signedIn = { userId: 'user-1' as string | null };
vi.mock('@clerk/express', () => ({
  clerkMiddleware: vi.fn(),
  requireAuth: vi.fn(),
  getAuth: () => ({ userId: signedIn.userId }),
}));
vi.mock('../../services/priceService.js', () => ({ priceService: mockPriceService }));
vi.mock('../../lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  initSentry: vi.fn(),
}));
vi.mock('../../lib/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const { default: pricesRouter } = await import('../../routes/prices.js');
const app = createTestApp(pricesRouter, '/api/prices');

describe('GET /api/prices/historical/:providerAssetId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    signedIn.userId = 'user-1';
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
  });

  it('routes encoded Yahoo index symbols to Yahoo historical lookup', async () => {
    mockPriceService.getAssetHistory.mockResolvedValue([
      { timestamp: 1767225600000, priceUsd: 5000 },
      { timestamp: 1767312000000, priceUsd: 5050 },
    ]);

    const res = await request(app).get('/api/prices/historical/%5EGSPC?provider=yahoo&days=365');

    expect(res.status).toBe(200);
    expect(mockPriceService.getAssetHistory).toHaveBeenCalledWith('yahoo', '^GSPC', 365);
    expect(res.body).toEqual({
      provider: 'yahoo',
      providerAssetId: '^GSPC',
      days: 365,
      data: [
        { timestamp: 1767225600000, price: 5000 },
        { timestamp: 1767312000000, price: 5050 },
      ],
    });
  });
});

describe('price routes that spend provider quota or write data', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    signedIn.userId = null;
  });

  it('refuses a signed-out price refresh before any provider or database work', async () => {
    const res = await request(app).post('/api/prices/refresh');

    expect(res.status).toBe(401);
    expect(mockPriceService.refreshAllPrices).not.toHaveBeenCalled();
    expect(mockPriceService.updatePositionValues).not.toHaveBeenCalled();
  });

  it('refuses a signed-out historical price lookup before calling a provider', async () => {
    const res = await request(app).get('/api/prices/historical/bitcoin?days=30');

    expect(res.status).toBe(401);
    expect(mockPriceService.getAssetHistory).not.toHaveBeenCalled();
  });

  it('still refreshes prices for a signed-in user', async () => {
    signedIn.userId = 'user-1';
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'user-1' });
    mockPriceService.refreshAllPrices.mockResolvedValue({ updated: 3, errors: 0 });

    const res = await request(app).post('/api/prices/refresh');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ updated: 3, errors: 0 });
  });
});
