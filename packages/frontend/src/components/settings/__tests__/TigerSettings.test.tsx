import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { TigerSettings } from '../TigerSettings';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/apiError';
import { CONNECTION_HINT } from '@/lib/mutationFeedback';
import type { TigerStatus } from '@/lib/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/tiger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tiger')>()),
  TIGER_POLL_MS: 20,
}));
vi.mock('@/lib/api', () => ({
  api: {
    getTigerStatus: vi.fn(),
    startTigerLogin: vi.fn(),
    chooseTigerAccount: vi.fn(),
    cancelTigerLogin: vi.fn(),
    testTiger: vi.fn(),
    disconnectTiger: vi.fn(),
    getAutoSyncStatus: vi.fn(),
    getTigerSyncRuns: vi.fn(),
  },
}));

// Fictional values only.
const LINK = 'https://www.example-tiger.test/device?user_code=ABCD-EFGH';
const NOT_CONNECTED: TigerStatus = {
  available: true,
  connected: false,
  testing: false,
  login: null,
};
const PENDING: TigerStatus = {
  ...NOT_CONNECTED,
  login: {
    state: 'pending',
    userCode: 'ABCD-EFGH',
    verificationUri: LINK,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  },
};

function dateInDays(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function connected(overrides: Partial<TigerStatus> = {}): TigerStatus {
  return {
    available: true,
    connected: true,
    testing: false,
    accountIdLast4: '0001',
    expiresOn: dateInDays(15),
    lastResult: 'ok',
    lastResultAt: '2026-12-14T02:00:00.000Z',
    login: null,
    ...overrides,
  };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TigerSettings />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getAutoSyncStatus).mockResolvedValue({ available: false });
  vi.mocked(api.getTigerSyncRuns).mockResolvedValue({ runs: [] });
  vi.mocked(api.getTigerStatus).mockResolvedValue(NOT_CONNECTED);
});

describe('Tiger connection settings', () => {
  it('says so when the server has Tiger off', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue({ available: false });
    mount();
    expect(await screen.findByText(/not available on this server/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Tiger' })).not.toBeInTheDocument();
  });

  it('walks the owner through the approval, then shows the connection', async () => {
    // A small model of the server: each route reads or changes this state.
    let server: TigerStatus = NOT_CONNECTED;
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.startTigerLogin).mockImplementation(async () => (server = PENDING));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Tiger' }));

    const link = await screen.findByRole('link', { name: /Open Tiger’s approval page/ });
    expect(link).toHaveAttribute('href', LINK);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument();
    expect(screen.getByText(/Sign in to Tiger in this browser first/)).toBeInTheDocument();
    expect(screen.getByText(/no trading permission/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Waiting for your approval/);

    // The owner approves on Tiger's site. The poll picks up the saved connection.
    server = connected({ testing: true, lastResult: null, lastResultAt: null });
    expect(await screen.findByText('Checking with Tiger…')).toBeInTheDocument();
    expect(screen.getByText('0001')).toBeInTheDocument();
    server = connected();
    expect(
      await screen.findByText('Connected. FolioBuddy read your Tiger account.')
    ).toBeInTheDocument();
    expect(screen.getByText(/^Reconnect by /)).toBeInTheDocument();
    expect(screen.getByText(/cannot trade or move money/)).toBeInTheDocument();
  });

  it('does not render a link that is not HTTPS', async () => {
    const login = { ...PENDING.login!, verificationUri: 'javascript:alert(1)' };
    vi.mocked(api.getTigerStatus).mockResolvedValue({ ...NOT_CONNECTED, login });
    mount();
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('cancels a login', async () => {
    let server: TigerStatus = PENDING;
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.cancelTigerLogin).mockImplementation(async () => {
      server = NOT_CONNECTED;
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Connect Tiger' })).toBeInTheDocument();
    expect(api.cancelTigerLogin).toHaveBeenCalledTimes(1);
  });

  it('explains a login that did not connect, and lets the owner start again', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue({
      ...NOT_CONNECTED,
      login: { state: 'failed', reason: 'no-account' },
    });
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent(/no live Tiger account/);
    expect(screen.getByRole('button', { name: 'Connect Tiger' })).toBeEnabled();
  });

  describe('a login that covers several accounts', () => {
    const CHOOSING: TigerStatus = {
      ...NOT_CONNECTED,
      login: {
        state: 'choosing',
        choiceId: 'choice-1',
        accounts: [{ last4: '0002' }, { last4: '0001' }],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    };

    it('asks for an account before it connects', async () => {
      vi.mocked(api.getTigerStatus).mockResolvedValue(CHOOSING);
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Connect Account' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Choose an account first.');
      expect(screen.getByRole('radio', { name: /ending 0002/ })).toHaveFocus();
      expect(api.chooseTigerAccount).not.toHaveBeenCalled();
    });

    it('connects the chosen account by its position', async () => {
      let server: TigerStatus = CHOOSING;
      vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
      vi.mocked(api.chooseTigerAccount).mockImplementation(async () => {
        server = connected();
        return server;
      });
      mount();
      fireEvent.click(await screen.findByRole('radio', { name: /ending 0001/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Connect Account' }));
      expect(await screen.findByText(/FolioBuddy read your Tiger account/)).toBeInTheDocument();
      expect(api.chooseTigerAccount).toHaveBeenCalledWith('choice-1', 1);
    });

    it('marks the linked account on a reconnect, and shows a refused choice', async () => {
      vi.mocked(api.getTigerStatus).mockResolvedValue(connected({ login: CHOOSING.login }));
      vi.mocked(api.chooseTigerAccount).mockRejectedValue(
        new ApiError('This Tiger login no longer waits for an account. Start again.', 409)
      );
      mount();
      expect(await screen.findByRole('radio', { name: /0001.*linked now/ })).toBeVisible();
      fireEvent.click(screen.getByRole('radio', { name: /ending 0002/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Connect Account' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/no longer waits for an account/);
    });

    it('cancels the choice', async () => {
      let server: TigerStatus = CHOOSING;
      vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
      vi.mocked(api.cancelTigerLogin).mockImplementation(async () => {
        server = NOT_CONNECTED;
      });
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      expect(await screen.findByRole('button', { name: 'Connect Tiger' })).toBeInTheDocument();
    });
  });

  it('shows why a login could not start', async () => {
    vi.mocked(api.startTigerLogin).mockRejectedValue(
      new ApiError('A Tiger login is already starting. Wait a moment.', 409)
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Tiger' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't start the Tiger login");
    expect(alert).toHaveTextContent('A Tiger login is already starting. Wait a moment.');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('gives the connection hint when Tiger or the server cannot answer', async () => {
    vi.mocked(api.startTigerLogin).mockRejectedValue(new ApiError('unavailable', 503));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Tiger' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(CONNECTION_HINT);
  });

  it('runs a check and shows a failure with its next step', async () => {
    let server: TigerStatus = connected();
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.testTiger).mockImplementation(async () => {
      server = connected({ testing: true });
      setTimeout(() => (server = connected({ lastResult: 'token-expired' })), 60);
      return server;
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Check Connection' }));
    expect(await screen.findByRole('button', { name: 'Checking…' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    // A reconnect waits for the check: the server refuses a login while one runs.
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(api.startTigerLogin).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Tiger's access has run out. Reconnect Tiger.")
    ).toBeInTheDocument();
  });

  it('warns when the access is about to run out', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue(connected({ expiresOn: dateInDays(2) }));
    mount();
    expect(await screen.findByText(/Reconnect within 2 days/)).toHaveClass('text-warning');
  });

  it('tells a user who may not connect Tiger, and offers no connect button', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue({ ...NOT_CONNECTED, canConnect: false });
    mount();
    expect(
      await screen.findByText(/Connecting Tiger is limited to the FolioBuddy owner for now/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Tiger' })).not.toBeInTheDocument();
  });

  it('lets a user who may not connect still check and disconnect a saved connection', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue(connected({ canConnect: false }));
    mount();
    expect(await screen.findByText(/limited to the FolioBuddy owner for now/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Disconnect/ })).toBeInTheDocument();
  });

  it('reconnects from the connected view', async () => {
    let server: TigerStatus = connected();
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.startTigerLogin).mockImplementation(
      async () => (server = connected({ login: PENDING.login }))
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument();
  });

  it('asks before disconnecting, then disconnects', async () => {
    let server: TigerStatus = connected();
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.disconnectTiger).mockImplementation(async () => {
      server = NOT_CONNECTED;
      return { revoked: true };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(screen.getByText(/Disconnect Tiger\?/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.disconnectTiger).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('button', { name: 'Connect Tiger' })).toBeInTheDocument();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tiger disconnected'));
  });

  it('tells the owner to remove FolioBuddy in Tiger when Tiger did not confirm', async () => {
    let server: TigerStatus = connected();
    vi.mocked(api.getTigerStatus).mockImplementation(async () => server);
    vi.mocked(api.disconnectTiger).mockImplementation(async () => {
      server = NOT_CONNECTED;
      return { revoked: false };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(
      await screen.findByText(/open Authorized Applications and remove FolioBuddy/)
    ).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows the Tiger sync history, and a reconnect when the daily sync could not read Tiger', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue(connected());
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue({
      available: true,
      connectors: {
        'ibkr-flex': null,
        'tiger-oauth': {
          result: 'reconnect',
          reason: 'token-expired',
          at: '2026-12-15T13:10:00.000Z',
          runId: null,
          needsReview: false,
        },
      },
    });
    vi.mocked(api.getTigerSyncRuns).mockResolvedValue({
      runs: [
        { id: 'run-1', kind: 'sync', createdAt: '2026-12-14T13:10:00.000Z', restoredAt: null },
      ],
    });
    mount();
    expect(await screen.findByText('Reconnect Tiger in Settings')).toHaveClass('text-warning');
    expect(await screen.findByRole('button', { name: 'Undo…' })).toBeInTheDocument();
    expect(screen.queryByText(/Sync Tiger/)).not.toBeInTheDocument();
  });

  it('shows no sync history to a user who may not sync Tiger', async () => {
    vi.mocked(api.getTigerStatus).mockResolvedValue(connected({ canConnect: false }));
    mount();
    expect(await screen.findByText(/ending/)).toBeInTheDocument();
    expect(screen.queryByText('Sync History')).not.toBeInTheDocument();
    expect(api.getTigerSyncRuns).not.toHaveBeenCalled();
  });
});
