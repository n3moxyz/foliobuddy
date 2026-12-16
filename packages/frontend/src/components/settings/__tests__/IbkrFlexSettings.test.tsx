import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { IbkrFlexSettings } from '../IbkrFlexSettings';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/apiError';
import { CONNECTION_HINT } from '@/lib/mutationFeedback';
import type { IbkrFlexStatus } from '@/lib/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({
  api: {
    getIbkrFlexStatus: vi.fn(),
    saveIbkrFlex: vi.fn(),
    testIbkrFlex: vi.fn(),
    disconnectIbkrFlex: vi.fn(),
    getIbkrFlexComparisons: vi.fn(),
    getAutoSyncStatus: vi.fn(),
    getIbkrRuns: vi.fn(),
  },
}));

// Fictional values only. A real token never belongs in this public repo.
const TOKEN = 'faketoken1234567890abcdef';
const NOT_CONNECTED: IbkrFlexStatus = { available: true, connected: false, testing: false };

function dateInDays(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function connected(overrides: Partial<IbkrFlexStatus> = {}): IbkrFlexStatus {
  return {
    available: true,
    connected: true,
    testing: false,
    tokenLast4: 'cdef',
    accountIdLast4: null,
    expiresOn: dateInDays(90),
    lastResult: null,
    lastResultAt: null,
    ...overrides,
  };
}

let client: QueryClient;

function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IbkrFlexSettings />
    </QueryClientProvider>
  );
}

/** Every mutation still cached, by its variables. */
const cachedVariables = () =>
  client
    .getMutationCache()
    .getAll()
    .map((mutation) => JSON.stringify(mutation.state.variables ?? null));

function fillForm(token = ` ${TOKEN} `) {
  fireEvent.change(screen.getByLabelText('Flex Token'), { target: { value: token } });
  fireEvent.change(screen.getByLabelText('Query ID'), { target: { value: '123456' } });
  fireEvent.change(screen.getByLabelText('Token Expiry'), {
    target: { value: dateInDays(90) },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(NOT_CONNECTED);
  vi.mocked(api.getIbkrFlexComparisons).mockResolvedValue({ comparisons: [] });
  vi.mocked(api.getAutoSyncStatus).mockResolvedValue({ available: false });
  vi.mocked(api.getIbkrRuns).mockResolvedValue([]);
});

describe('IBKR Flex connection settings', () => {
  it('says so when the server has broker connections off', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue({ available: false });
    mount();
    expect(await screen.findByText(/not available on this server/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Flex Token')).not.toBeInTheDocument();
    expect(screen.queryByText('How to get a token')).not.toBeInTheDocument();
  });

  it('keeps the token out of password managers and session replays', async () => {
    mount();
    const input = await screen.findByLabelText('Flex Token');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveAttribute('data-sentry-mask');
    expect(input).toHaveAttribute('data-1p-ignore');
    expect(input).toHaveAttribute('data-lpignore', 'true');
  });

  it('checks every field before saving and focuses the first bad one', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Save and Check' }));
    expect(screen.getAllByRole('alert')).toHaveLength(3);
    expect(screen.getByLabelText('Flex Token')).toHaveFocus();
    expect(screen.getByLabelText('Flex Token')).toHaveAttribute('aria-invalid', 'true');
    expect(api.saveIbkrFlex).not.toHaveBeenCalled();
  });

  it('saves the token, checks it and shows the result', async () => {
    // A small model of the server: each route reads or changes this state.
    let server: IbkrFlexStatus = NOT_CONNECTED;
    vi.mocked(api.getIbkrFlexStatus).mockImplementation(async () => server);
    vi.mocked(api.saveIbkrFlex).mockImplementation(async () => (server = connected()));
    vi.mocked(api.testIbkrFlex).mockImplementation(async () => {
      server = connected({ testing: true });
      // The check finishes on the server a moment later.
      setTimeout(() => {
        server = connected({
          accountIdLast4: '0000',
          lastResult: 'ok',
          lastResultAt: '2026-12-02T07:00:00.000Z',
        });
      }, 100);
      return server;
    });
    const { container } = mount();
    await screen.findByLabelText('Flex Token');
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save and Check' }));

    // TanStack passes the mutation context as a second argument.
    await waitFor(() =>
      expect(vi.mocked(api.saveIbkrFlex).mock.calls[0]?.[0]).toEqual({
        token: TOKEN,
        queryId: '123456',
        expiresOn: dateInDays(90),
      })
    );
    expect(await screen.findByText(/^Checking with IBKR/)).toBeInTheDocument();
    expect(api.testIbkrFlex).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('IBKR Flex token saved');
    // The form unmounts, so the token leaves the page.
    expect(screen.queryByLabelText('Flex Token')).not.toBeInTheDocument();
    expect(container.innerHTML).not.toContain(TOKEN);
    // Nor does the token stay in the mutation cache after the save.
    await waitFor(() => expect(cachedVariables().join()).not.toContain(TOKEN));

    // The status polls while the check runs, then shows what it found.
    expect(
      await screen.findByText('Connected. FolioBuddy read your IBKR report.', {}, { timeout: 4000 })
    ).toBeInTheDocument();
    expect(screen.getByText('0000')).toBeInTheDocument();
  });

  it('does not let a status read from before a check undo it', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected());
    mount();
    await screen.findByRole('button', { name: 'Check Connection' });
    // A background read starts, then answers late with the state from before the check.
    let answerLate: ((value: IbkrFlexStatus) => void) | undefined;
    vi.mocked(api.getIbkrFlexStatus).mockImplementationOnce(
      () => new Promise((resolve) => (answerLate = resolve))
    );
    void client.refetchQueries({ queryKey: ['brokers', 'ibkr-flex'] });
    await waitFor(() => expect(answerLate).toBeDefined());
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected({ testing: true }));
    vi.mocked(api.testIbkrFlex).mockResolvedValue(connected({ testing: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Check Connection' }));
    await waitFor(() => expect(api.testIbkrFlex).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(client.getQueryData(['brokers', 'ibkr-flex'])).toMatchObject({ testing: true })
    );
    answerLate?.(connected());
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Polling depends on `testing`, so the stale read must not clear it.
    expect(client.getQueryData(['brokers', 'ibkr-flex'])).toMatchObject({ testing: true });
    expect(screen.getByText(/^Checking with IBKR/)).toBeInTheDocument();
  });

  it('waits for a running check before the token can be replaced', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected({ testing: true }));
    mount();
    const replace = await screen.findByRole('button', { name: 'Replace Token' });
    expect(replace).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(replace);
    expect(screen.queryByLabelText('Flex Token')).not.toBeInTheDocument();
  });

  it('does not save a new token while an earlier check still runs', async () => {
    // Disconnected during a check: the form shows, but the server still runs that check,
    // and it would not check a token saved now.
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue({ ...NOT_CONNECTED, testing: true });
    mount();
    await screen.findByLabelText('Flex Token');
    expect(screen.getByText(/A connection check is still running/)).toBeInTheDocument();
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save and Check' }));
    expect(screen.getByRole('button', { name: 'Save and Check' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(api.saveIbkrFlex).not.toHaveBeenCalled();
  });

  it('keeps the values and shows the server reason when saving fails', async () => {
    vi.mocked(api.saveIbkrFlex).mockRejectedValue(
      new ApiError('This Flex token has already expired. Create a new token in IBKR.', 400)
    );
    mount();
    await screen.findByLabelText('Flex Token');
    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Save and Check' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't save the token");
    expect(alert).toHaveTextContent('This Flex token has already expired.');
    expect(screen.getByLabelText('Query ID')).toHaveValue('123456');
    expect(api.testIbkrFlex).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the saved token, account, expiry warning and last result', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(
      connected({ accountIdLast4: '0000', expiresOn: dateInDays(5), lastResult: 'token-expired' })
    );
    mount();
    expect(await screen.findByText('cdef')).toBeInTheDocument();
    expect(screen.getByText('0000')).toBeInTheDocument();
    expect(screen.getByText(/^Expires in 5 days/)).toHaveClass('text-warning');
    // The comparison list below has a loading status of its own.
    const statuses = screen.getAllByRole('status').map((element) => element.textContent);
    expect(statuses).toContainEqual(expect.stringMatching(/IBKR says this token has expired/));
  });

  it('points to the query settings when the report does not fit', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected({ lastResult: 'unsupported' }));
    mount();
    expect(await screen.findByText(/^FolioBuddy cannot use this report/)).toHaveTextContent(
      /How to get a token/
    );
    expect(screen.getByText('How to get a token')).toBeInTheDocument();
    expect(screen.getByText(/Linked after the first successful check/)).toBeInTheDocument();
  });

  it('names the failed action when a check cannot start', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected());
    vi.mocked(api.testIbkrFlex).mockRejectedValue(
      new ApiError('Too many IBKR checks are waiting.', 503)
    );
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Check Connection' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't start the check");
    expect(alert).toHaveTextContent(CONNECTION_HINT);
  });

  it('replaces the token from a form that can be cancelled', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected());
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Replace Token' }));
    expect(screen.getByText(/must read the same IBKR account/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Replace Token' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Flex Token')).not.toBeInTheDocument();
  });

  it('disconnects after confirmation and returns to the form', async () => {
    let server = connected();
    vi.mocked(api.getIbkrFlexStatus).mockImplementation(async () => server);
    vi.mocked(api.disconnectIbkrFlex).mockImplementation(async () => {
      server = NOT_CONNECTED;
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect(screen.getByText(/^Disconnect IBKR Flex\?/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.disconnectIbkrFlex).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByLabelText('Flex Token')).toBeInTheDocument();
    expect(api.disconnectIbkrFlex).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('IBKR Flex disconnected');
  });

  it('returns focus to the trigger when the confirmation is cancelled', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected());
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveFocus();
  });

  it('offers a retry when the status cannot load', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockRejectedValue(new Error('offline'));
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent(/IBKR Flex connection/);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows the last daily sync and the sync history with undo under the connection', async () => {
    vi.mocked(api.getIbkrFlexStatus).mockResolvedValue(connected());
    vi.mocked(api.getAutoSyncStatus).mockResolvedValue({
      available: true,
      connectors: {
        'ibkr-flex': {
          result: 'needs-review',
          reason: 'new-link',
          at: '2026-12-15T13:10:00.000Z',
          runId: null,
          needsReview: true,
        },
        'tiger-oauth': null,
      },
    });
    vi.mocked(api.getIbkrRuns).mockResolvedValue([
      { id: 'run-2', kind: 'sync', createdAt: '2026-12-14T13:10:00.000Z', restoredAt: null },
      { id: 'run-1', kind: 'cash', createdAt: '2026-12-13T13:10:00.000Z', restoredAt: null },
    ]);
    mount();
    expect(await screen.findByText(/^Daily sync needs review · /)).toBeInTheDocument();
    expect(
      screen.getByText('Review the changes on the IBKR group in Portfolio.')
    ).toBeInTheDocument();
    expect(await screen.findAllByRole('button', { name: 'Undo…' })).toHaveLength(2);
    expect(screen.getByText(/Cash edit/)).toBeInTheDocument();
  });
});
