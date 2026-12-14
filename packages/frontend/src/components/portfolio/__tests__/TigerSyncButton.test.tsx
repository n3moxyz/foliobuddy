import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/apiError';
import { installAuthSession } from '@/lib/authSession';
import { usePrivacyStore } from '@/stores/privacyStore';
import type { Position, TigerStatus, TigerSyncResult, TigerSyncStatus } from '@/lib/types';
import { TigerSyncButton } from '../TigerSyncButton';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../tigerSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tigerSync')>()),
  TIGER_SYNC_POLL_MS: 20,
}));
vi.mock('@/lib/api', () => ({
  api: {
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

// Fictional values only.
const CONNECTED: TigerStatus = {
  available: true,
  connected: true,
  testing: false,
  login: null,
  canConnect: true,
};
const CASH = {
  source: 'tiger' as const,
  capturedAt: '2026-12-15T02:00:00.000Z',
  baseCurrency: 'USD',
  baseCash: 1234.5,
  baseToUsd: 1,
  netCashUsd: 1234.5,
  balances: [{ currency: 'USD', cashBalance: 1234.5, fxRateToUsd: 1 }],
};
const REVIEW = [
  {
    id: 'p1',
    symbol: 'ACME',
    previousQuantity: 10,
    quantity: 12,
    previousAvgCostNative: null,
    avgCostNative: 7.5,
    costCurrency: 'USD',
    cash: false,
  },
];
const STATE = 'a'.repeat(64);
const READY: TigerSyncStatus = {
  state: 'ready',
  previewState: STATE,
  asOf: '2026-12-15T02:00:00.000Z',
  expiresAt: '2026-12-15T02:10:00.000Z',
  unchanged: false,
  review: REVIEW,
  cash: CASH,
};
const RESULT: TigerSyncResult = {
  applied: true,
  verified: true,
  runId: 'run-1',
  unchanged: false,
  review: REVIEW,
  cash: CASH,
};

function mount(cashPosition?: Position) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TigerSyncButton cashPosition={cashPosition} />
    </QueryClientProvider>
  );
}

let server: TigerSyncStatus;
beforeEach(() => {
  vi.clearAllMocks();
  installAuthSession('tiger-owner', 'tiger-session', async () => 'tiger-token');
  usePrivacyStore.setState({ valuesHidden: false });
  server = { state: 'idle' };
  vi.mocked(api.getTigerStatus).mockResolvedValue(CONNECTED);
  vi.mocked(api.getTigerSync).mockImplementation(async () => server);
  vi.mocked(api.createTigerCashPosition).mockResolvedValue({ id: 'cash-1' });
  vi.mocked(api.previewTigerSync).mockImplementation(async () => {
    server = READY;
    return { state: 'reading' };
  });
  vi.mocked(api.applyTigerSync).mockResolvedValue(RESULT);
  vi.mocked(api.cancelTigerSync).mockResolvedValue(undefined);
});

const syncButton = () => screen.findByRole('button', { name: 'Sync Tiger' });

describe('Sync Tiger', () => {
  it.each<[string, TigerStatus]>([
    ['the feature is off', { available: false }],
    ['Tiger is not connected', { ...CONNECTED, connected: false }],
    ['this user may not sync', { ...CONNECTED, canConnect: false }],
  ])('shows no button when %s', async (_name, status) => {
    vi.mocked(api.getTigerStatus).mockResolvedValue(status);
    const view = mount();
    await waitFor(() => expect(api.getTigerStatus).toHaveBeenCalled());
    await waitFor(() => expect(view.container).toBeEmptyDOMElement());
  });

  it('reads Tiger, shows the review, and saves only after a confirmation', async () => {
    mount();
    fireEvent.click(await syncButton());
    expect(await screen.findByText('Review the changes')).toBeInTheDocument();
    expect(api.createTigerCashPosition).toHaveBeenCalledTimes(1);
    expect(api.previewTigerSync).toHaveBeenCalledTimes(1);
    expect(api.applyTigerSync).not.toHaveBeenCalled();
    expect(screen.getByText('ACME')).toBeInTheDocument();
    expect(screen.getByText(/Shares: 10 → 12/)).toBeInTheDocument();
    expect(screen.getByText(/Average cost: Not saved → /)).toBeInTheDocument();
    expect(screen.getByText('USD Cash / Debt')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(await screen.findByText('Saved and verified')).toBeInTheDocument();
    expect(api.applyTigerSync).toHaveBeenCalledWith(STATE, expect.anything());
    expect(toast.success).toHaveBeenCalledWith('Tiger synced and verified');
  });

  it('compares cash against the saved Tiger cash record', async () => {
    const saved = {
      ibkrCash: {
        ...CASH,
        balances: [
          { currency: 'USD', cashBalance: 1234.5, fxRateToUsd: 1 },
          { currency: 'HKD', cashBalance: 80, fxRateToUsd: 0.128 },
        ],
      },
    } as Position;
    mount(saved);
    fireEvent.click(await syncButton());
    await screen.findByText('Review the changes');
    // USD is unchanged, so it is not listed. HKD left the account, so it is.
    expect(screen.queryByText('USD Cash / Debt')).not.toBeInTheDocument();
    expect(screen.getByText('HKD Cash / Debt')).toBeInTheDocument();
    expect(screen.getByText(/No balance reported/)).toBeInTheDocument();
  });

  it('hides money and quantities in the review when values are hidden', async () => {
    usePrivacyStore.setState({ valuesHidden: true });
    mount();
    fireEvent.click(await syncButton());
    await screen.findByText('Review the changes');
    expect(screen.queryByText(/Shares: 10 → 12/)).not.toBeInTheDocument();
    expect(screen.queryByText(/1,234/)).not.toBeInTheDocument();
    expect(screen.queryByText(/7\.5/)).not.toBeInTheDocument();
  });

  it('warns when the save could not be verified', async () => {
    vi.mocked(api.applyTigerSync).mockResolvedValue({ ...RESULT, verified: false });
    mount();
    fireEvent.click(await syncButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }));
    expect(await screen.findByText('Saved, but not verified')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Sync History can undo this sync/);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('drops the server preview when the review is cancelled', async () => {
    mount();
    fireEvent.click(await syncButton());
    await screen.findByText('Review the changes');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(api.cancelTigerSync).toHaveBeenCalledTimes(1));
    expect(api.applyTigerSync).not.toHaveBeenCalled();
  });

  it('shows why the read stopped and offers another sync', async () => {
    vi.mocked(api.previewTigerSync).mockImplementation(async () => {
      server = { state: 'failed', message: 'Tiger changed during the read. Sync again.' };
      return { state: 'reading' };
    });
    mount();
    fireEvent.click(await syncButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tiger changed during the read. Sync again.'
    );
    expect(screen.getByRole('button', { name: 'Sync Again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  });

  it('shows the server refusal when the read cannot start', async () => {
    vi.mocked(api.previewTigerSync).mockRejectedValue(
      new ApiError('Finish or cancel the Tiger login first.', 409)
    );
    mount();
    fireEvent.click(await syncButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Finish or cancel the Tiger login first.'
    );
  });

  it('shows the refusal and keeps the dialog open when the save is refused', async () => {
    vi.mocked(api.applyTigerSync).mockImplementation(async () => {
      server = { state: 'idle' };
      throw new ApiError('Tiger was reconnected. Sync again.', 409);
    });
    mount();
    fireEvent.click(await syncButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Save Changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tiger was reconnected. Sync again.'
    );
    expect(screen.queryByText('Saved and verified')).not.toBeInTheDocument();
  });
});
