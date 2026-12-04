import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PositionCostChanges } from '../PositionCostChanges';
import { api } from '@/lib/api';
import type { PositionCostChange } from '@/lib/types';
import { usePrivacyStore } from '@/stores/privacyStore';

vi.mock('@/lib/api', () => ({ api: { getPositionCostChanges: vi.fn() } }));

// SYNTHETIC values only.
const NOTES: PositionCostChange[] = [
  {
    id: 'note-2',
    currency: 'NOK',
    previousAvgCostNative: 8.5,
    avgCostNative: 8.18,
    source: 'statement',
    statementAsOf: '2026-12-02T04:59:59.000Z',
    createdAt: '2026-12-02T22:00:00.000Z',
  },
  {
    id: 'note-1',
    currency: 'NOK',
    previousAvgCostNative: 8.18,
    avgCostNative: 8.5,
    source: 'restore',
    statementAsOf: null,
    createdAt: '2026-12-01T22:00:00.000Z',
  },
];

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PositionCostChanges positionId="position-1" />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  usePrivacyStore.setState({ valuesHidden: false });
  vi.mocked(api.getPositionCostChanges).mockResolvedValue(NOTES);
});

describe('PositionCostChanges', () => {
  it('lists each cost change with its source and the old and new cost', async () => {
    mount();
    expect(await screen.findByText('IBKR statement')).toBeInTheDocument();
    expect(api.getPositionCostChanges).toHaveBeenCalledWith('position-1');
    expect(screen.getByText(/Statement for/)).toBeInTheDocument();
    expect(screen.getByText('IBKR sync undone')).toBeInTheDocument();
    const [statement] = screen.getAllByRole('listitem');
    expect(statement).toHaveTextContent(/8\.50.*to.*8\.18/);
  });

  it('adds decimals until two close costs look different', async () => {
    vi.mocked(api.getPositionCostChanges).mockResolvedValue([
      { ...NOTES[0], previousAvgCostNative: 1250.004, avgCostNative: 1250.001 },
    ]);
    mount();
    const [note] = await screen.findAllByRole('listitem');
    expect(note).toHaveTextContent(/1,250\.004.*to.*1,250\.001/);
  });

  it('masks the costs while values are hidden', async () => {
    usePrivacyStore.setState({ valuesHidden: true });
    mount();
    const [statement] = await screen.findAllByRole('listitem');
    expect(statement).not.toHaveTextContent(/8\.5|8\.18/);
    expect(statement).toHaveTextContent('IBKR statement');
  });

  it('shows nothing for a position without cost changes', async () => {
    vi.mocked(api.getPositionCostChanges).mockResolvedValue([]);
    const { container } = mount();
    await waitFor(() => expect(api.getPositionCostChanges).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('offers to try again when the notes fail to load', async () => {
    vi.mocked(api.getPositionCostChanges).mockRejectedValue(new Error('offline'));
    mount();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
