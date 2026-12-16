// Settings → Broker Sync: the daily sync hour, its default and the next run.
import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { UserPreferences } from '@/lib/types';
import { BrokerSyncScheduleSection } from '../BrokerSyncScheduleSection';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/api', () => ({
  api: { getUserPreferences: vi.fn(), updateUserPreferences: vi.fn() },
}));
// A native select stands in for the Radix one, which needs layout APIs jsdom lacks.
vi.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
    children: ReactNode;
  }) => (
    <select
      aria-label="Sync Time"
      value={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

const PREFERENCES: UserPreferences = {
  snapshotHour: 5,
  snapshotTimezone: 'Asia/Singapore',
  perpExposureUsd: null,
  brokerSyncHour: null,
  brokerSyncDefaultHour: 21,
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BrokerSyncScheduleSection />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getUserPreferences).mockResolvedValue(PREFERENCES);
});

describe('Broker Sync time', () => {
  it('shows the app default hour and the next run in the snapshot timezone', async () => {
    mount();
    const select = await screen.findByRole('combobox', { name: 'Sync Time' });
    expect(select).toHaveValue('default');
    expect(screen.getByRole('option', { name: 'Default (9:00pm)' })).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(25);
    expect(screen.getByText(/^Next sync:/)).toHaveTextContent(/9:00pm Singapore time/);
    expect(screen.getByText(/snapshot timezone, Singapore/)).toBeInTheDocument();
  });

  it('saves a chosen hour, and null for the default', async () => {
    vi.mocked(api.updateUserPreferences).mockImplementation(async (data) => ({
      ...PREFERENCES,
      ...data,
    }));
    mount();
    const select = await screen.findByRole('combobox', { name: 'Sync Time' });
    fireEvent.change(select, { target: { value: '18' } });
    await waitFor(() =>
      expect(api.updateUserPreferences).toHaveBeenCalledWith({ brokerSyncHour: 18 })
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Broker sync time saved'));
    await waitFor(() => expect(select).toHaveValue('18'));
    expect(screen.getByText(/^Next sync:/)).toHaveTextContent('6:00pm');
    fireEvent.change(select, { target: { value: 'default' } });
    await waitFor(() =>
      expect(api.updateUserPreferences).toHaveBeenLastCalledWith({ brokerSyncHour: null })
    );
  });

  it('shows a saved hour as chosen', async () => {
    vi.mocked(api.getUserPreferences).mockResolvedValue({ ...PREFERENCES, brokerSyncHour: 7 });
    mount();
    expect(await screen.findByRole('combobox', { name: 'Sync Time' })).toHaveValue('7');
  });
});
