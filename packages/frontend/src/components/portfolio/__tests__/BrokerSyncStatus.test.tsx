// The daily sync status under a broker group, and the review it opens. Synthetic data only.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { AutoSyncRun, AutoSyncStatus, IbkrCashSnapshot, TigerSyncStatus } from '@/lib/types';
import { MASKED_MONEY_VALUE, usePrivacyStore } from '@/stores/privacyStore';
import { BrokerSyncStatus } from '../BrokerSyncStatus';
import { IBKR_REVIEW, TIGER_REVIEW, autoSyncLine } from '../brokerAutoSync';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({
  api: {
    getAutoSyncStatus: vi.fn(),
    dismissAutoSyncReview: vi.fn(),
    getIbkrFlexStatus: vi.fn(),
    getIbkrFlexSync: vi.fn(),
    createIbkrCashPosition: vi.fn(),
    previewIbkrFlexSync: vi.fn(),
    applyIbkrFlexSync: vi.fn(),
    cancelIbkrFlexSync: vi.fn(),
    getIbkrRuns: vi.fn(),
    restoreIbkr: vi.fn(),
    getTigerStatus: vi.fn(),
    getTigerSync: vi.fn(),
    createTigerCashPosition: vi.fn(),
    previewTigerSync: vi.fn(),
    applyTigerSync: vi.fn(),
    cancelTigerSync: vi.fn(),
    getTigerSyncRuns: vi.fn(),
    restoreTigerSync: vi.fn(),
  },
}));

const AT = '2026-12-15T13:10:00.000Z';
const STATE = 'c'.repeat(64);
const run = (overrides: Partial<AutoSyncRun> = {}): AutoSyncRun => ({
  result: 'synced',
  reason: null,
  at: AT,
  runId: 'run-1',
  needsReview: false,
  ...overrides,
});
const status = (ibkr: AutoSyncRun | null, tiger: AutoSyncRun | null = null): AutoSyncStatus => ({
  available: true,
  connectors: { 'ibkr-flex': ibkr, 'tiger-oauth': tiger },
});
const cash: IbkrCashSnapshot = {
  capturedAt: AT,
  source: 'ibkr',
  baseCurrency: 'USD',
  baseCash: 321.5,
  baseToUsd: 1,
  netCashUsd: 321.5,
  balances: [{ currency: 'USD', cashBalance: 321.5, fxRateToUsd: 1 }],
};
const preview: TigerSyncStatus = {
  state: 'ready',
  previewState: STATE,
  asOf: AT,
  expiresAt: '2026-12-15T13:20:00.000Z',
  unchanged: false,
  review: [
    {
      id: 'alfa',
      symbol: 'ALFA',
      cash: false,
      previousQuantity: 12,
      quantity: 0,
      previousAvgCostNative: 40,
      avgCostNative: 40,
      costCurrency: 'USD',
    },
  ],
  cash,
};
const daysFromNow = (days: number) => {
  const date = new Date(Date.now() + days * 86_400_000);
  return date.toISOString().slice(0, 10);
};

function mount(review = IBKR_REVIEW) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BrokerSyncStatus review={review} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getAutoSyncStatus).mockResolvedValue(status(run()));
  vi.mocked(api.getIbkrFlexStatus).mockResolvedValue({ available: true, connected: true });
  vi.mocked(api.getTigerStatus).mockResolvedValue({
    available: true,
    connected: true,
    canConnect: true,
    expiresOn: daysFromNow(30),
  });
  vi.mocked(api.getIbkrFlexSync).mockResolvedValue(preview);
  vi.mocked(api.createIbkrCashPosition).mockResolvedValue({ id: 'cash' } as never);
  vi.mocked(api.previewIbkrFlexSync).mockResolvedValue(preview);
  vi.mocked(api.applyIbkrFlexSync).mockResolvedValue({
    applied: true,
    verified: true,
    runId: 'run-2',
    unchanged: false,
    review: preview.state === 'ready' ? preview.review : [],
    cash,
  });
  vi.mocked(api.dismissAutoSyncReview).mockResolvedValue(undefined);
});
afterEach(() => act(() => usePrivacyStore.getState().setValuesHidden(false)));

describe('the status line', () => {
  it('shows the last daily sync as a muted line', async () => {
    mount();
    const line = await screen.findByText(/^Synced daily · /);
    expect(line).toHaveClass('text-muted-foreground');
    expect(screen.queryByRole('button', { name: 'Review Changes' })).not.toBeInTheDocument();
  });

  it.each([
    [{ result: 'no-change' as const, reason: 'stale' }, /^Nothing new from IBKR · /],
    [{ result: 'no-change' as const }, /^Synced daily, no changes · /],
    [{ result: 'failed' as const, reason: 'error' }, /It runs again tomorrow\.$/],
    [{ result: 'running' as const }, /^Daily sync is running$/],
  ])('words each result: %o', (overrides, text) => {
    expect(autoSyncLine(run(overrides), IBKR_REVIEW).text).toMatch(text);
  });

  it('says when no daily sync has run yet', () => {
    expect(autoSyncLine(null, TIGER_REVIEW).text).toBe('Daily sync has not run yet');
  });

  it('renders nothing when broker connections are off or the broker is not connected', async () => {
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue({ available: false });
    const off = mount();
    await waitFor(() => expect(api.getAutoSyncStatus).toHaveBeenCalled());
    expect(off.container).toBeEmptyDOMElement();
    off.unmount();
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue(status(run()));
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue({ available: true, connected: false });
    const disconnected = mount();
    await waitFor(() => expect(api.getIbkrFlexStatus).toHaveBeenCalled());
    expect(disconnected.container).toBeEmptyDOMElement();
  });
});

describe('Tiger', () => {
  it('shows the reconnect-by date next to the result', async () => {
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue(status(null, run()));
    mount(TIGER_REVIEW);
    expect(await screen.findByText(/^Synced daily · /)).toHaveTextContent(/Reconnect by /);
  });

  it('asks to reconnect in Settings once the grant has run out, with no review', async () => {
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue(
      status(null, run({ result: 'needs-review', reason: 'closes', needsReview: true }))
    );
    vi.mocked(api.getTigerStatus).mockResolvedValue({
      available: true,
      connected: true,
      canConnect: true,
      expiresOn: daysFromNow(-2),
    });
    mount(TIGER_REVIEW);
    expect(await screen.findByText('Reconnect Tiger in Settings')).toHaveClass('text-warning');
    expect(screen.queryByRole('button', { name: 'Review Changes' })).not.toBeInTheDocument();
  });

  it('shows the reconnect result the same way', () => {
    expect(autoSyncLine(run({ result: 'reconnect' }), TIGER_REVIEW)).toEqual({
      text: 'Reconnect Tiger in Settings',
      tone: 'warning',
    });
  });

  it('shows nothing to a user who may not sync Tiger', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue({
      available: true,
      connected: true,
      canConnect: false,
    });
    const view = mount(TIGER_REVIEW);
    await waitFor(() => expect(api.getTigerStatus).toHaveBeenCalled());
    expect(view.container).toBeEmptyDOMElement();
  });
});

describe('a sync that waits for review', () => {
  beforeEach(() => {
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue(
      status(run({ result: 'needs-review', reason: 'closes', runId: null, needsReview: true }))
    );
  });

  it('shows a notice with one action that opens the review', async () => {
    mount();
    expect(
      await screen.findByText('A holding would close. The daily IBKR sync saved nothing.')
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review Changes' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Review IBKR Sync')).toBeInTheDocument();
    expect(await within(dialog).findByText('ALFA')).toBeInTheDocument();
    expect(api.createIbkrCashPosition).toHaveBeenCalled();
    expect(api.previewIbkrFlexSync).toHaveBeenCalled();
    expect(api.applyIbkrFlexSync).not.toHaveBeenCalled();
  });

  it('saves the reviewed preview only on Save Changes', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Review Changes' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(api.applyIbkrFlexSync).toHaveBeenCalledWith(STATE));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('IBKR changes saved and verified')
    );
  });

  it('keeps the saved result open after the save clears the notice', async () => {
    vi.mocked(api.applyIbkrFlexSync).mockImplementation(async () => {
      // The save marks the review done, so the next status read has no notice.
      vi.mocked(api.getAutoSyncStatus).mockResolvedValue(status(run()));
      return {
        applied: true,
        verified: false,
        runId: 'run-2',
        unchanged: false,
        review: preview.state === 'ready' ? preview.review : [],
        cash,
      };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Review Changes' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(api.getAutoSyncStatus).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Saved, but not verified')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('dismisses the review without saving', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Review Changes' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(api.dismissAutoSyncReview).toHaveBeenCalledWith('ibkr-flex'));
    expect(api.applyIbkrFlexSync).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('masks quantities and costs in the review when values are hidden', async () => {
    act(() => usePrivacyStore.getState().setValuesHidden(true));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Review Changes' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('ALFA');
    expect(dialog).toHaveTextContent(MASKED_MONEY_VALUE);
    expect(dialog).not.toHaveTextContent('321.5');
  });

  it.each([
    [
      'edited',
      'Your IBKR records changed after the last sync, or a sync was undone. FolioBuddy does not overwrite your edits by itself. The daily IBKR sync saved nothing.',
    ],
    [
      'custody',
      "You hold shares for someone else at IBKR, so the broker's share count may include them. The daily IBKR sync saved nothing.",
    ],
    [
      'cost-jump',
      'An average cost changed by more than 10% with no trade to explain it, or became zero. The daily IBKR sync saved nothing.',
    ],
  ])('explains a %s review in its own words', async (reason, text) => {
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue(
      status(run({ result: 'needs-review', reason, runId: null, needsReview: true }))
    );
    mount();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review Changes' })).toBeInTheDocument();
  });

  it('shows a refused review as the server’s fixed text', async () => {
    vi.mocked(api.previewIbkrFlexSync).mockResolvedValue({
      state: 'failed',
      message: 'Select exactly one owned IBKR USD cash position',
    });
    vi.mocked(api.getIbkrFlexSync).mockResolvedValue({
      state: 'failed',
      message: 'Select exactly one owned IBKR USD cash position',
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Review Changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Select exactly one owned IBKR USD cash position'
    );
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  });
});
