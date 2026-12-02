import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  nativeNodeFetchIntegration: vi.fn((options: unknown) => ({ name: 'NodeFetch', options })),
}));

vi.mock('@sentry/node', () => ({
  init: mocks.init,
  nativeNodeFetchIntegration: mocks.nativeNodeFetchIntegration,
}));
vi.mock('../lib/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { initSentry, isUnrecordedFetch } = await import('../lib/sentry.js');
const { IBKR_FLEX_BASE_URL } = await import('../services/brokers/ibkrFlex.js');
const { TIGER_GATEWAY_URL } = await import('../services/brokers/tigerOAuth.js');

describe('Sentry setup', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('never records fetches whose URLs carry the private X roster', () => {
    expect(
      isUnrecordedFetch('https://api.twitterapi.io/twitter/tweet/advanced_search?query=(from%3Aa)')
    ).toBe(true);
    expect(isUnrecordedFetch('https://query1.finance.yahoo.com/v1/finance/search?q=NVDA')).toBe(
      false
    );
    expect(isUnrecordedFetch('not a url')).toBe(false);
  });

  it('never records IBKR Flex fetches, whose URLs carry the Flex token', () => {
    const token = 'faketoken1234567890abcdef';
    expect(isUnrecordedFetch(`${IBKR_FLEX_BASE_URL}/SendRequest?t=${token}&q=1&v=3`)).toBe(true);
    expect(isUnrecordedFetch(`${IBKR_FLEX_BASE_URL}/GetStatement?t=${token}&q=2&v=3`)).toBe(true);
    // Any IBKR host, so a Flex host change cannot leak a token.
    for (const host of [
      'gdcdyn.interactivebrokers.com',
      'INTERACTIVEBROKERS.COM.',
      'x.y.interactivebrokers.com',
    ])
      expect(isUnrecordedFetch(`https://${host}/AccountManagement?t=${token}`)).toBe(true);
    // Lookalike domains are still recorded.
    expect(isUnrecordedFetch('https://notinteractivebrokers.com/x')).toBe(false);
    expect(isUnrecordedFetch('https://interactivebrokers.com.example.org/x')).toBe(false);
  });

  it('never records Tiger broker fetches', () => {
    expect(isUnrecordedFetch(TIGER_GATEWAY_URL)).toBe(true);
    for (const host of ['openapi-oauth2.tigerfintech.com', 'TIGERFINTECH.COM.'])
      expect(isUnrecordedFetch(`https://${host}/token`)).toBe(true);
    expect(isUnrecordedFetch('https://nottigerfintech.com/x')).toBe(false);
    expect(isUnrecordedFetch('https://tigerfintech.com.example.org/x')).toBe(false);
  });

  it('wires that filter into the fetch integration', () => {
    vi.stubEnv('SENTRY_DSN', 'https://public@example.ingest.sentry.io/1');

    initSentry();

    const [options] = mocks.nativeNodeFetchIntegration.mock.calls[0] as [
      { ignoreOutgoingRequests: (url: string) => boolean },
    ];
    expect(options.ignoreOutgoingRequests('https://api.twitterapi.io/twitter/x')).toBe(true);
    expect(options.ignoreOutgoingRequests(`${IBKR_FLEX_BASE_URL}/SendRequest?t=x`)).toBe(true);
    expect(options.ignoreOutgoingRequests(TIGER_GATEWAY_URL)).toBe(true);
    expect(mocks.init).toHaveBeenCalledWith(
      expect.objectContaining({ integrations: [expect.objectContaining({ name: 'NodeFetch' })] })
    );
  });
});
