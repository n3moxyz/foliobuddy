import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlexComparisons } from '../FlexComparisons';
import { api } from '@/lib/api';
import type { FlexComparison } from '@/lib/types';
import { MASKED_MONEY_VALUE, usePrivacyStore } from '@/stores/privacyStore';

vi.mock('@/lib/api', () => ({ api: { getIbkrFlexComparisons: vi.fn() } }));

// SYNTHETIC values only: made-up tickers, quantities and cash.
const DIFFERS: FlexComparison = {
  id: 'cmp-2',
  flexAsOf: '2026-12-03T04:59:59.000Z',
  codexAsOf: '2026-12-02T22:00:00.000Z',
  result: 'differs',
  createdAt: '2026-12-03T12:01:00.000Z',
  details: {
    version: 1,
    tradesBetween: 1,
    compared: { holdings: 2, currencies: 2, executions: 4 },
    counts: { holdings: 3, cash: 1, executions: 1, unexplained: 4 },
    holdings: [
      {
        instrumentId: 101,
        symbol: 'SYNA',
        currency: 'USD',
        field: 'quantity',
        flex: 15,
        codex: 10,
        tradesBetween: 5,
        explained: true,
      },
      {
        instrumentId: 202,
        symbol: '9999.T',
        currency: 'JPY',
        field: 'avgCost',
        flex: 1525.5,
        codex: 1500,
        tradesBetween: 0,
        explained: false,
      },
      {
        instrumentId: null,
        symbol: 'SYNZ',
        currency: 'USD',
        field: 'trades',
        flex: null,
        codex: null,
        tradesBetween: 10,
        explained: false,
      },
    ],
    cash: [{ currency: 'JPY', flex: 12345, codex: 15000, explained: false }],
    executions: [
      {
        onlyIn: 'flex',
        symbol: 'SYNA',
        currency: 'USD',
        side: 'SELL',
        quantity: 3,
        date: '2026-11-25T15:00:00.000Z',
      },
    ],
  },
};
const MATCH: FlexComparison = {
  ...DIFFERS,
  id: 'cmp-1',
  flexAsOf: '2026-12-02T04:59:59.000Z',
  codexAsOf: '2026-12-01T22:00:00.000Z',
  result: 'match',
  details: {
    ...DIFFERS.details,
    tradesBetween: 0,
    counts: { holdings: 0, cash: 0, executions: 0, unexplained: 0 },
    holdings: [],
    cash: [],
    executions: [],
  },
};

function mount(checkRunning = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (running: boolean) => (
    <QueryClientProvider client={client}>
      <FlexComparisons checkRunning={running} />
    </QueryClientProvider>
  );
  const result = render(view(checkRunning));
  return { ...result, rerunning: (running: boolean) => result.rerender(view(running)) };
}

beforeEach(() => {
  vi.clearAllMocks();
  usePrivacyStore.setState({ valuesHidden: false });
  vi.mocked(api.getIbkrFlexComparisons).mockResolvedValue({ comparisons: [DIFFERS, MATCH] });
});

describe('Flex vs Codex comparisons', () => {
  it('explains when no comparison exists yet', async () => {
    vi.mocked(api.getIbkrFlexComparisons).mockResolvedValue({ comparisons: [] });
    mount();
    expect(await screen.findByText(/No comparisons yet/)).toBeInTheDocument();
  });

  it('shows where the check stands and one line per report', async () => {
    mount();
    expect(
      await screen.findByText('The latest report has unexplained differences. Review them below.')
    ).toBeInTheDocument();
    expect(screen.getByText('Differs: 4 unexplained differences')).toBeInTheDocument();
    expect(screen.getByText('Match')).toBeInTheDocument();
    // A report with no differences has nothing to expand.
    expect(screen.getAllByRole('group')).toHaveLength(1);
  });

  it('lists each difference with its status', async () => {
    mount();
    fireEvent.click(await screen.findByText('Differs: 4 unexplained differences'));
    const table = screen.getByRole('table');
    expect(table).toHaveTextContent('SYNA quantity');
    expect(table).toHaveTextContent('Explained by trades');
    expect(table).toHaveTextContent('9999.T average cost');
    expect(table).toHaveTextContent(/1,525\.50/);
    expect(table).toHaveTextContent('JPY cash');
    expect(table).toHaveTextContent(/12,345/);
    expect(table).toHaveTextContent('SYNZ traded, but in neither read');
    expect(table).toHaveTextContent(/Sell 3 SYNA/);
    expect(screen.getAllByText('Unexplained')).toHaveLength(4);
  });

  it('marks a cost difference as the statement cost FolioBuddy uses', async () => {
    const statementCost: FlexComparison = {
      ...MATCH,
      result: 'explained',
      details: {
        ...MATCH.details,
        counts: { holdings: 1, cash: 0, executions: 0, unexplained: 0 },
        holdings: [{ ...DIFFERS.details.holdings[1], explained: true }],
      },
    };
    vi.mocked(api.getIbkrFlexComparisons).mockResolvedValue({ comparisons: [statementCost] });
    mount();
    fireEvent.click(await screen.findByText(/^Explained/));
    const table = screen.getByRole('table');
    expect(table).toHaveTextContent('9999.T average cost');
    expect(table).toHaveTextContent('Expected: statement cost');
    expect(table).not.toHaveTextContent('Unexplained');
  });

  it('masks quantities and cash while values are hidden', async () => {
    usePrivacyStore.setState({ valuesHidden: true });
    mount();
    fireEvent.click(await screen.findByText('Differs: 4 unexplained differences'));
    const table = screen.getByRole('table');
    expect(table).not.toHaveTextContent('12,345');
    expect(table).not.toHaveTextContent('1,525.5');
    expect(table).not.toHaveTextContent(/\b15\b/);
    expect(table).toHaveTextContent(MASKED_MONEY_VALUE);
  });

  it('reloads once a running check finishes', async () => {
    const { rerunning } = mount(true);
    await screen.findByText('Match');
    expect(api.getIbkrFlexComparisons).toHaveBeenCalledTimes(1);
    rerunning(false);
    await waitFor(() => expect(api.getIbkrFlexComparisons).toHaveBeenCalledTimes(2));
  });
});
