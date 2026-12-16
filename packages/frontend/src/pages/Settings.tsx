import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { api } from '@/lib/api';
import { useCurrencyStore } from '@/stores/currencyStore';
import { useThemeStore, Theme } from '@/stores/themeStore';
import { useShortcutsStore } from '@/stores/shortcutsStore';
import { usePageTitle } from '@/hooks/usePageTitle';
import { formatCount, formatDateTime } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { BrandMark } from '@/components/layout/BrandMark';
import { SnapshotScheduleSection } from '@/components/settings/SnapshotScheduleSection';
import { BrokerSyncScheduleSection } from '@/components/settings/BrokerSyncScheduleSection';
import { IbkrDeviceSettings } from '@/components/settings/IbkrDeviceSettings';
import { IbkrFlexSettings } from '@/components/settings/IbkrFlexSettings';
import { TigerSettings } from '@/components/settings/TigerSettings';
import { TradeSortSelect } from '@/components/trades/TradeSortSelect';
import { RefreshCw, Download, Camera } from 'lucide-react';
import { version } from '../../../../package.json';

export default function Settings() {
  usePageTitle('Settings');
  const queryClient = useQueryClient();
  const { currency, setCurrency } = useCurrencyStore();
  const { theme, setTheme } = useThemeStore();
  const { enabled: shortcutsEnabled, setEnabled: setShortcutsEnabled } = useShortcutsStore();
  const [refreshingPrices, setRefreshingPrices] = useState(false);
  const [refreshingFx, setRefreshingFx] = useState(false);
  const [creatingSnapshot, setCreatingSnapshot] = useState(false);

  const { data: fxRates } = useQuery({
    queryKey: ['fx', 'rates'],
    queryFn: api.getFxRates,
  });

  const { data: prices } = useQuery({
    queryKey: ['prices', 'current'],
    queryFn: api.getCurrentPrices,
  });

  const handleRefreshPrices = async () => {
    if (refreshingPrices) return;
    setRefreshingPrices(true);
    try {
      await api.refreshPrices();
      queryClient.invalidateQueries();
      toast.success('Prices refreshed');
    } catch (error) {
      console.error('Failed to refresh prices:', error);
      toast.error('Price refresh failed', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setRefreshingPrices(false);
    }
  };

  const handleRefreshFx = async () => {
    if (refreshingFx) return;
    setRefreshingFx(true);
    try {
      await api.refreshFxRates();
      queryClient.invalidateQueries({ queryKey: ['fx'] });
      queryClient.invalidateQueries({ queryKey: ['assets'] });
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
      toast.success('FX rates refreshed');
    } catch (error) {
      console.error('Failed to refresh FX rates:', error);
      toast.error('FX refresh failed', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setRefreshingFx(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (creatingSnapshot) return;
    setCreatingSnapshot(true);
    try {
      await api.createSnapshot();
      queryClient.invalidateQueries({ queryKey: ['snapshots'] });
      toast.success('Snapshot created');
    } catch (error) {
      console.error('Failed to create snapshot:', error);
      toast.error('Snapshot failed', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
    } finally {
      setCreatingSnapshot(false);
    }
  };

  const usdSgdRate = fxRates?.find((r) => r.fromCcy === 'USD' && r.toCcy === 'SGD');

  return (
    <div className="space-y-6">
      <div className="animate-fade-in-up flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Settings</h1>
          <p className="text-sm text-muted-foreground">Configure your portfolio dashboard</p>
        </div>
      </div>

      <div>
        <h2 className="text-base font-semibold mb-1">Display Settings</h2>
        <p className="text-sm text-muted-foreground mb-4">Customise how data is displayed</p>
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label htmlFor="currency-select">Default Currency</Label>
              <p className="text-sm text-muted-foreground">Display values in USD or SGD</p>
            </div>
            <Select value={currency} onValueChange={(v) => setCurrency(v as 'USD' | 'SGD')}>
              <SelectTrigger id="currency-select" className="w-full sm:w-[120px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="USD">USD</SelectItem>
                <SelectItem value="SGD">SGD</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {usdSgdRate && (
            <div className="p-3 bg-muted rounded-md">
              <p className="text-sm">
                Current USD/SGD rate:{' '}
                <span className="font-mono">{usdSgdRate.rate.toFixed(4)}</span>
              </p>
              <p className="text-xs text-muted-foreground">
                Last updated: {formatDateTime(usdSgdRate.timestamp)}
              </p>
            </div>
          )}

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label htmlFor="default-trade-sort">Default Trade Order</Label>
              <p className="text-sm text-muted-foreground">
                Saved in this browser for all trade tables. Open trades sort last by exit date.
                Column headers temporarily override this order.
              </p>
            </div>
            <TradeSortSelect id="default-trade-sort" />
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label htmlFor="theme-select">Appearance</Label>
              <p className="text-sm text-muted-foreground">Choose your preferred theme</p>
            </div>
            <Select value={theme} onValueChange={(v) => setTheme(v as Theme)}>
              <SelectTrigger id="theme-select" className="w-full sm:w-[120px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="light">Light</SelectItem>
                <SelectItem value="dark">Dark</SelectItem>
                <SelectItem value="system">System</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label htmlFor="shortcuts-select">Keyboard Shortcuts</Label>
              <p className="text-sm text-muted-foreground">
                Single-key navigation (D, P, T, N, H, I, S) and / for theme
              </p>
            </div>
            <Select
              value={shortcutsEnabled ? 'on' : 'off'}
              onValueChange={(v) => setShortcutsEnabled(v === 'on')}
            >
              <SelectTrigger id="shortcuts-select" className="w-full sm:w-[120px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="on">On</SelectItem>
                <SelectItem value="off">Off</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>

      <Separator />

      <SnapshotScheduleSection />

      <Separator />

      <IbkrDeviceSettings />

      <Separator />

      <BrokerSyncScheduleSection />

      <Separator />

      <IbkrFlexSettings />

      <Separator />

      <TigerSettings />

      <Separator />

      <div>
        <h2 className="text-base font-semibold mb-1">Data Management</h2>
        <p className="text-sm text-muted-foreground mb-4">Refresh prices and manage snapshots</p>
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Refresh Prices</Label>
              <p className="text-sm text-muted-foreground">
                Fetch latest prices from CoinGecko, Yahoo Finance and fund managers (
                {formatCount(prices?.length || 0, 'asset')})
              </p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
              onClick={handleRefreshPrices}
              aria-disabled={refreshingPrices}
              aria-label={refreshingPrices ? 'Refreshing prices…' : 'Refresh prices'}
            >
              <RefreshCw className={`h-4 w-4 mr-2 ${refreshingPrices ? 'animate-spin' : ''}`} />
              {refreshingPrices ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Refresh FX Rates</Label>
              <p className="text-sm text-muted-foreground">
                Update USD exchange rates for SGD, GBP, JPY, TWD, KRW and NOK
              </p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
              onClick={handleRefreshFx}
              aria-disabled={refreshingFx}
              aria-label={refreshingFx ? 'Refreshing FX rates…' : 'Refresh FX rates'}
            >
              <RefreshCw className={`h-4 w-4 mr-2 ${refreshingFx ? 'animate-spin' : ''}`} />
              {refreshingFx ? 'Refreshing…' : 'Refresh'}
            </Button>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Create Snapshot</Label>
              <p className="text-sm text-muted-foreground">
                Save current portfolio state for historical tracking
              </p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
              onClick={handleCreateSnapshot}
              aria-disabled={creatingSnapshot}
            >
              <Camera className={`h-4 w-4 mr-2`} />
              {creatingSnapshot ? 'Creating…' : 'Create Snapshot'}
            </Button>
          </div>
        </div>
      </div>

      <Separator />

      <div>
        <h2 className="text-base font-semibold mb-1">Export Data</h2>
        <p className="text-sm text-muted-foreground mb-4">Download your portfolio data</p>
        <div className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Full Portfolio Export</Label>
              <p className="text-sm text-muted-foreground">Download all data as Excel file</p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation"
              onClick={() => window.open(api.exportExcel(), '_blank')}
            >
              <Download className="h-4 w-4 mr-2" />
              Export Excel
            </Button>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Positions CSV</Label>
              <p className="text-sm text-muted-foreground">Download positions as CSV</p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation"
              onClick={() => window.open(api.exportPositionsCsv(), '_blank')}
              aria-label="Export CSV of positions"
            >
              <Download className="h-4 w-4 mr-2" />
              Export CSV
            </Button>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label>Trades CSV</Label>
              <p className="text-sm text-muted-foreground">Download trade history as CSV</p>
            </div>
            <Button
              variant="outline"
              className="self-start sm:self-auto touch-manipulation"
              onClick={() => window.open(api.exportTradesCsv(), '_blank')}
              aria-label="Export CSV of trades"
            >
              <Download className="h-4 w-4 mr-2" />
              Export CSV
            </Button>
          </div>
        </div>
      </div>

      <Separator />

      <div>
        <h2 className="text-base font-semibold mb-4">About</h2>
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-3">
            <BrandMark className="h-10 w-10" />
            <p>
              <strong>FolioBuddy</strong> v{version}
              {__BUILD_SHA__ && (
                <span className="text-muted-foreground"> · Build {__BUILD_SHA__}</span>
              )}
            </p>
          </div>
          <p className="text-muted-foreground">
            A private portfolio dashboard for a small circle: crypto, equities, funds and cash side
            by side, with live prices, daily snapshots and honest benchmarks.
          </p>
          <a
            className="inline-block text-primary underline underline-offset-4"
            href="https://github.com/n3moxyz/foliobuddy/blob/main/CHANGELOG.md"
          >
            Changelog
          </a>
          <div className="pt-4">
            <p className="text-muted-foreground">Data Sources:</p>
            <ul className="list-disc list-inside text-muted-foreground">
              <li>Prices: CoinGecko, Yahoo Finance and fund-manager NAV feeds</li>
              <li>FX rates: CoinGecko, with Yahoo Finance as a fallback</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
