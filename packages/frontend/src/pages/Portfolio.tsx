import { isTigerCashPosition } from '@/components/portfolio/tigerSync';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';
import { useState, useMemo } from 'react';
import {
  usePositions,
  usePortfolioSummary,
  useDeleteAllPositions,
  useDrawdownStats,
  useFxRates,
} from '@/hooks/usePortfolio';
import { toast } from '@/lib/toast';
import { useCurrencyStore } from '@/stores/currencyStore';
import { USD_SGD_FALLBACK_RATE } from '@foliobuddy/shared';
import {
  formatDrawdown,
  formatPercent,
  getPnLColorClass,
  isStablecoinCategory,
  cn,
} from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { PositionTable } from '@/components/portfolio/PositionTable';
import { isIbkrCashPosition } from '@/components/portfolio/ibkrCash';
import { copyPositionsToClipboard } from '@/components/portfolio/positionClipboard';
import { CollapsibleCard } from '@/components/portfolio/CollapsibleCard';
import { PositionForm } from '@/components/portfolio/PositionForm';
import { NativeCostReconciliation } from '@/components/portfolio/NativeCostReconciliation';
import { UpdateNavModal } from '@/components/portfolio/UpdateNavModal';
import { PageActionHeader } from '@/components/layout/PageActionHeader';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Plus,
  Pencil,
  Download,
  Copy,
  Check,
  Trash2,
  MoreVertical,
  FileSpreadsheet,
  Coins,
  Banknote,
  Users,
  Wallet,
  TrendingUp,
  TrendingDown,
  LineChart,
} from 'lucide-react';
import { api } from '@/lib/api';
import { FormattedNumberInput } from '@/components/ui/formatted-number-input';
import { useCollapsibleState } from '@/hooks/useCollapsibleState';
import type { Position } from '@/lib/types';
import { Skeleton } from '@/components/ui/skeleton';
import { HelpTooltip } from '@/components/ui/HelpTooltip';
import { usePageTitle } from '@/hooks/usePageTitle';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { usePerpExposure } from '@/hooks/usePerpExposure';
import { usePortfolioGroupOrders } from '@/hooks/usePortfolioGroupOrders';
import { calculateExposurePct } from '@/lib/exposure';
import { calculatePositionGroupPnL } from '@/components/portfolio/positionGroupMath';
import { useMoneyFormatter } from '@/hooks/useMoneyFormatter';
import { isNonNegativeNumberInput } from '@/lib/formValidation';
import { formatMilestoneDate } from '@/lib/portfolioHistory';

const PERP_EXPOSURE_INPUT_ID = 'perp-exposure-input';
const PERP_EXPOSURE_INLINE_INPUT_ID = 'perp-exposure-inline-input';
const PERP_EXPOSURE_ERROR_ID = 'perp-exposure-error';
const PERP_EXPOSURE_INLINE_ERROR_ID = 'perp-exposure-inline-error';
const PERP_EXPOSURE_ERROR_TEXT = 'Enter a perp exposure of 0 or more.';
const PORTFOLIO_SECTION_SKELETON_KEYS = ['primary', 'secondary'] as const;
const PORTFOLIO_ROW_SKELETON_KEYS = ['first', 'second', 'third'] as const;
const EQUITY_GROUP_BY_KEY = 'foliobuddy-equity-group-by';
type EquityGroupBy = 'broker' | 'equityType';

interface SectionConfig {
  id: string;
  label: string;
  filter: (p: Position) => boolean;
  icon: React.ReactNode;
  accentColor: string;
}

// Section config — add new categories here
const SECTION_CONFIG: SectionConfig[] = [
  {
    id: 'crypto',
    label: 'Crypto',
    filter: (p) =>
      p.asset.category !== 'EQUITY' &&
      p.asset.category !== 'UNIT_TRUST' &&
      !isStablecoinCategory(p.asset.category),
    icon: <Coins className="h-4 w-4 text-crypto" />,
    accentColor: 'border-crypto/40 bg-crypto/5',
  },
  {
    id: 'equities',
    label: 'Equities',
    filter: (p) => p.asset.category === 'EQUITY' || p.asset.category === 'UNIT_TRUST',
    icon: <LineChart className="h-4 w-4 text-equities" />,
    accentColor: 'border-equities/40 bg-equities/5',
  },
  {
    id: 'cash',
    label: 'Cash',
    filter: (p) => isStablecoinCategory(p.asset.category),
    icon: <Banknote className="h-4 w-4 text-cash" />,
    accentColor: 'border-cash/40 bg-cash/5',
  },
];

// Custody ("Held for Others") accent — single source of truth, mirrored across
// the mobile heading and the desktop CollapsibleCard render paths.
const CUSTODY_CONFIG = {
  iconClass: 'h-4 w-4 shrink-0 text-custody',
  accentColor: 'border-custody/40 bg-custody/5',
};

function loadEquityGroupBy(): EquityGroupBy {
  try {
    return localStorage.getItem(EQUITY_GROUP_BY_KEY) === 'equityType' ? 'equityType' : 'broker';
  } catch {
    return 'broker';
  }
}

function saveEquityGroupBy(value: EquityGroupBy) {
  try {
    localStorage.setItem(EQUITY_GROUP_BY_KEY, value);
  } catch {
    // localStorage may be unavailable in privacy-restricted browser contexts.
  }
}

export default function Portfolio() {
  const isPhone = useMediaQuery('(max-width: 639.98px)');
  const groupOrders = usePortfolioGroupOrders();
  usePageTitle('Portfolio');
  const { currency } = useCurrencyStore();
  const { formatCurrency } = useMoneyFormatter();
  // isPending, not isLoading: a first load paused offline or in a hidden tab has
  // no data yet, so it must show the skeleton rather than an empty state.
  const {
    data: positions,
    isPending: positionsPending,
    isError: positionsError,
    refetch: retryPositions,
    isFetching: positionsFetching,
  } = usePositions();
  const {
    data: summary,
    isPending: summaryPending,
    isError: summaryError,
    isFetching: summaryFetching,
    refetch: retrySummary,
  } = usePortfolioSummary();
  const { data: fxRates } = useFxRates();
  const { currentDrawdownPct, maxDrawdownPct, maxDrawdownDate } = useDrawdownStats(
    summary?.totalValueUsd ?? 0,
    summary?.lastUpdated
  );
  const maxDrawdownDateLabel = formatMilestoneDate(maxDrawdownDate);
  const {
    perpExposure,
    savePerpExposure,
    hasLoaded: perpExposureLoaded,
    isError: perpExposureError,
    isFetching: perpExposureFetching,
    refetch: retryPerpExposure,
    isSaving: perpExposureSaving,
  } = usePerpExposure();
  // Editing needs a loaded value, not a successful latest refresh. A save sends the whole value
  // and reports its own failure, so a refresh that fails leaves the perp controls usable.
  const perpExposureActionsDisabled = !perpExposureLoaded || perpExposureSaving;
  const perpMenuLabel = perpExposure > 0 ? 'Edit Perp' : 'Add Perp';
  const deleteAllMutation = useDeleteAllPositions();
  const [showAddForm, setShowAddForm] = useState(false);
  const [showNativeReconciliation, setShowNativeReconciliation] = useState(false);
  const [navAssetId, setNavAssetId] = useState<string | null>(null);
  const navAsset = positions?.find((position) => position.assetId === navAssetId)?.asset;
  const [showDeleteAllConfirm, setShowDeleteAllConfirm] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [equityGroupBy, setEquityGroupBy] = useState<EquityGroupBy>(loadEquityGroupBy);

  const [editingPerp, setEditingPerp] = useState(false);
  const [editingPerpInline, setEditingPerpInline] = useState(false);
  const [perpInput, setPerpInput] = useState('');

  const fxRate = useMemo(() => {
    if (summary && summary.totalValueUsd > 0 && summary.totalValueSgd > 0) {
      return summary.totalValueSgd / summary.totalValueUsd;
    }
    return USD_SGD_FALLBACK_RATE;
  }, [summary]);

  const usdFxRates = useMemo(() => {
    const rates: Record<string, number> = { USD: 1, SGD: fxRate };

    for (const rate of fxRates ?? []) {
      const from = rate.fromCcy.toUpperCase();
      const to = rate.toCcy.toUpperCase();
      if (from === 'USD' && rate.rate > 0) {
        rates[to] = rate.rate;
      } else if (to === 'USD' && rate.rate > 0) {
        rates[from] = 1 / rate.rate;
      }
    }

    return rates;
  }, [fxRates, fxRate]);

  // Helper to convert values based on currency
  const convertValue = (usdValue: number | null | undefined) => {
    if (usdValue === null || usdValue === undefined) return usdValue;
    return currency === 'SGD' ? usdValue * fxRate : usdValue;
  };

  const handlePerpDialogOpen = () => {
    if (perpExposureActionsDisabled) return;
    setPerpInput(perpExposure.toString());
    setEditingPerp(true);
  };

  const handlePerpSave = () => {
    if (!isNonNegativeNumberInput(perpInput)) return;

    if (savePerpExposure(Number(perpInput))) {
      setEditingPerp(false);
    }
  };

  const handlePerpKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handlePerpSave();
    } else if (e.key === 'Escape') {
      setEditingPerp(false);
    }
  };

  const handlePerpInlineEdit = () => {
    if (perpExposureActionsDisabled) return;
    setPerpInput((convertValue(perpExposure) ?? perpExposure).toString());
    setEditingPerpInline(true);
  };

  const handlePerpInlineSave = () => {
    if (!isNonNegativeNumberInput(perpInput)) {
      setPerpInput((convertValue(perpExposure) ?? perpExposure).toString());
      setEditingPerpInline(false);
      return;
    }

    const displayValue = Number(perpInput);
    const usdValue = currency === 'SGD' ? displayValue / fxRate : displayValue;
    if (savePerpExposure(usdValue)) {
      setEditingPerpInline(false);
    }
  };

  const handlePerpInlineKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      // Blur is the single save path, avoiding an Enter + unmount double PATCH.
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setPerpInput((convertValue(perpExposure) ?? perpExposure).toString());
      setEditingPerpInline(false);
    }
  };

  // Shared by the Cash section's Perp row and the perp dialog.
  const handlePerpRemove = () => {
    if (perpExposureActionsDisabled) return;
    savePerpExposure(0);
    setPerpInput('');
    setEditingPerp(false);
    setEditingPerpInline(false);
  };

  const perpInputIsValid = isNonNegativeNumberInput(perpInput);
  const perpInputShowsError = perpInput.length > 0 && !perpInputIsValid;

  const handleEquityGroupByChange = (value: EquityGroupBy) => {
    setEquityGroupBy(value);
    saveEquityGroupBy(value);
  };

  const renderEquityGroupToggle = (className?: string) => (
    <div
      className={cn(
        'inline-flex min-h-11 shrink-0 items-center rounded-md border bg-background p-0.5 sm:min-h-9',
        className
      )}
      role="group"
      aria-label="Equities grouping"
    >
      {[
        { value: 'broker' as const, label: 'By Broker' },
        { value: 'equityType' as const, label: 'By Type' },
      ].map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={equityGroupBy === option.value}
          onClick={(event) => {
            event.stopPropagation();
            handleEquityGroupByChange(option.value);
          }}
          className={cn(
            'min-h-10 rounded-sm px-3 text-xs font-medium transition-colors touch-manipulation sm:min-h-8',
            equityGroupBy === option.value
              ? 'bg-primary/10 text-primary'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );

  const { isExpanded, toggle } = useCollapsibleState();

  const { ownedPositions, custodyPositions } = useMemo(() => {
    if (!positions) return { ownedPositions: [] as Position[], custodyPositions: [] as Position[] };
    return {
      ownedPositions: positions.filter((p) => !p.custodyOf),
      custodyPositions: positions.filter((p) => !!p.custodyOf),
    };
  }, [positions]);

  const nonCashPositionCount = positions
    ? ownedPositions.filter((position) => !isStablecoinCategory(position.asset.category)).length
    : undefined;

  const ibkrSyncAnchor = ownedPositions.find(isIbkrCashPosition);
  // The Tiger cash record lives in the Cash section. The Tiger sync review compares against it.
  const tigerSyncAnchor = ownedPositions.find(isTigerCashPosition);

  const sections = useMemo(() => {
    return SECTION_CONFIG.map((config) => {
      const filtered = ownedPositions.filter(config.filter);
      const groupPnL = calculatePositionGroupPnL(filtered);

      return {
        ...config,
        positions: filtered,
        total: filtered.reduce((s, p) => s + (p.marketValueUsd || 0), 0),
        pnlUsd: groupPnL.pnlUsd,
        pnlPct: groupPnL.pnlPct,
      };
    }).filter((s) => s.positions.length > 0);
  }, [ownedPositions]);

  // Custody section totals
  const custodyTotal = useMemo(() => {
    return custodyPositions.reduce((s, p) => s + (p.marketValueUsd || 0), 0);
  }, [custodyPositions]);
  const custodyGroupPnL = useMemo(
    () => calculatePositionGroupPnL(custodyPositions),
    [custodyPositions]
  );

  // Unique custody names from existing positions (for dropdown)
  const existingCustodyNames = useMemo(() => {
    const names = new Set<string>();
    for (const position of custodyPositions) {
      if (position.custodyOf) {
        names.add(position.custodyOf);
      }
    }
    return Array.from(names).sort();
  }, [custodyPositions]);

  // Same formula as the Dashboard. Undefined (shown as "-") until positions, the summary and the
  // perp setting have loaded, so the hero never shows a figure that leaves perps out, and when
  // something is exposed against a zero total. A refresh that fails keeps the last value.
  const exposurePct = useMemo(
    () =>
      calculateExposurePct({
        positions,
        totalValueUsd: summary?.totalValueUsd,
        perpExposureUsd: perpExposureLoaded ? perpExposure : undefined,
      }),
    [positions, summary?.totalValueUsd, perpExposure, perpExposureLoaded]
  );
  const summaryTotal = summary
    ? formatCurrency(convertValue(summary.totalValueUsd), currency, 0)
    : '-';
  const summaryPnl = summary
    ? formatCurrency(convertValue(summary.unrealizedPnL), currency, 0)
    : '-';
  const summaryPnlColor = getPnLColorClass(summary?.unrealizedPnL);
  const summaryCostBasis = summary
    ? formatCurrency(convertValue(summary.totalCostBasis), currency, 0)
    : '-';

  function groupPreference(sectionId: string) {
    if (sectionId === 'equities') return groupOrders.preference(`equities:${equityGroupBy}`);
    return groupOrders.preference(sectionId === 'cash' ? 'cash:storage' : 'crypto:storage');
  }

  return (
    <div className="space-y-6">
      <PageActionHeader
        title="Portfolio"
        subtitle={`${positions?.length ?? 0} position${positions?.length === 1 ? '' : 's'}`}
        stickyOnMobile={false}
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              className="hidden sm:inline-flex"
              onClick={async () => {
                if (positions && positions.length > 0) {
                  const success = await copyPositionsToClipboard(positions);
                  if (success) {
                    setCopiedAll(true);
                    setTimeout(() => setCopiedAll(false), 2000);
                  } else {
                    toast.error('Copy failed', { description: 'Clipboard access was denied.' });
                  }
                }
              }}
              disabled={!positions || positions.length === 0}
            >
              {copiedAll ? (
                <Check className="h-4 w-4 mr-1 text-profit" />
              ) : (
                <Copy className="h-4 w-4 mr-1" />
              )}
              {copiedAll ? 'Copied!' : 'Copy All'}
            </Button>
            <Button
              size="sm"
              className="hidden touch-manipulation sm:inline-flex"
              onClick={() => setShowAddForm(true)}
            >
              <Plus className="h-4 w-4 mr-1" />
              Add Position
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="hidden touch-manipulation sm:inline-flex"
                  aria-label="More options"
                >
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {/* The Cash section's perp controls disappear with its last position, but
                    perps outlive positions (Delete All keeps them), so the menu always has one. */}
                <DropdownMenuItem
                  onClick={handlePerpDialogOpen}
                  disabled={perpExposureActionsDisabled}
                >
                  <Pencil className="h-4 w-4 mr-2" />
                  {perpMenuLabel}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setShowNativeReconciliation(true)}>
                  <Pencil className="h-4 w-4 mr-2" />
                  Reconcile IBKR Costs
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-destructive"
                  onClick={() => setShowDeleteAllConfirm(true)}
                  disabled={!positions || positions.length === 0}
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  Delete All
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => window.open(api.exportPositionsCsv(), '_blank')}>
                  <Download className="h-4 w-4 mr-2" />
                  Export CSV
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => window.open(api.exportExcel(), '_blank')}>
                  <FileSpreadsheet className="h-4 w-4 mr-2" />
                  Export Excel
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  className="touch-manipulation sm:hidden"
                  aria-label="More actions"
                >
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  className="min-h-11"
                  onClick={async () => {
                    if (positions && positions.length > 0) {
                      const success = await copyPositionsToClipboard(positions);
                      if (success) {
                        setCopiedAll(true);
                        setTimeout(() => setCopiedAll(false), 2000);
                      } else {
                        toast.error('Copy failed', { description: 'Clipboard access was denied.' });
                      }
                    }
                  }}
                  disabled={!positions || positions.length === 0}
                >
                  <Copy className="h-4 w-4 mr-2" />
                  Copy All
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11"
                  onClick={handlePerpDialogOpen}
                  disabled={perpExposureActionsDisabled}
                >
                  <Pencil className="h-4 w-4 mr-2" />
                  {perpMenuLabel}
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11"
                  onClick={() => setShowNativeReconciliation(true)}
                >
                  <Pencil className="h-4 w-4 mr-2" />
                  Reconcile IBKR Costs
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11"
                  onClick={() => window.open(api.exportPositionsCsv(), '_blank')}
                >
                  <Download className="h-4 w-4 mr-2" />
                  Export CSV
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11"
                  onClick={() => window.open(api.exportExcel(), '_blank')}
                >
                  <FileSpreadsheet className="h-4 w-4 mr-2" />
                  Export Excel
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="min-h-11 text-destructive"
                  onClick={() => setShowDeleteAllConfirm(true)}
                  disabled={!positions || positions.length === 0}
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  Delete All
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        <section aria-label="Portfolio summary" aria-busy={summaryPending || undefined}>
          <div className="pb-1">
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-3 rounded-md border border-border/80 bg-card/50 p-3 shadow-sm sm:hidden">
              <div className="min-w-0">
                <p className="text-xs leading-none text-muted-foreground">Total Value</p>
                <p className="mt-1 truncate font-mono text-base font-semibold tabular-nums">
                  {summaryTotal}
                </p>
              </div>
              <div className="min-w-0">
                <p className="text-xs leading-none text-muted-foreground">YTD P&L</p>
                <p
                  className={`mt-1 truncate font-mono text-base font-semibold tabular-nums ${summaryPnlColor}`}
                >
                  {summaryPnl}
                </p>
                <p
                  className={`font-mono text-[11px] leading-none tabular-nums ${summaryPnlColor}`}
                  aria-hidden={!summary || undefined}
                >
                  {summary ? formatPercent(summary.unrealizedPnLPct) : '\u00a0'}
                </p>
              </div>
              <Button
                size="sm"
                className="shrink-0 px-3"
                aria-label="Add position"
                onClick={() => setShowAddForm(true)}
              >
                <Plus className="h-4 w-4 mr-1" />
                Add
              </Button>
              <div className="col-span-3 grid grid-cols-2 divide-x divide-border border-t pt-3">
                <div className="pr-3">
                  <div className="flex items-center gap-1">
                    <p className="text-xs text-muted-foreground">YTD Start</p>
                    <HelpTooltip
                      label="YTD Start"
                      content="First recorded portfolio value this year"
                    />
                  </div>
                  <p className="font-mono text-sm font-medium tabular-nums">{summaryCostBasis}</p>
                </div>
                <div className="pl-3">
                  <div className="flex items-center gap-1">
                    <p className="text-xs text-muted-foreground">MDD</p>
                    <HelpTooltip
                      label="MDD"
                      content="Largest peak-to-trough decline in USD this year. The date below marks the trough."
                    />
                  </div>
                  <p
                    className={`font-mono text-sm font-medium tabular-nums ${maxDrawdownPct && maxDrawdownPct > 0 ? 'text-loss' : 'text-muted-foreground'}`}
                  >
                    {formatDrawdown(maxDrawdownPct)}
                  </p>
                  <p
                    className="mt-1 text-[11px] text-muted-foreground"
                    aria-hidden={!maxDrawdownDateLabel || undefined}
                  >
                    {maxDrawdownDateLabel ? (
                      <>
                        (<time dateTime={maxDrawdownDate!}>{maxDrawdownDateLabel}</time>)
                      </>
                    ) : (
                      '\u00a0'
                    )}
                  </p>
                </div>
              </div>
            </div>

            <div className="hidden sm:block">
              <div className="flex items-baseline gap-3 flex-wrap">
                <p className="text-[2rem] font-bold leading-none tracking-tight tabular-nums sm:text-4xl">
                  {summaryTotal}
                </p>
                {summary && summary.unrealizedPnL !== 0 && (
                  <span
                    className={`inline-flex items-center gap-1 text-sm font-medium ${getPnLColorClass(summary.unrealizedPnL)}`}
                  >
                    {summary.unrealizedPnL >= 0 ? (
                      <TrendingUp className="h-4 w-4" />
                    ) : (
                      <TrendingDown className="h-4 w-4" />
                    )}
                    {summaryPnl} ({formatPercent(summary.unrealizedPnLPct)})
                  </span>
                )}
              </div>

              <div
                role="region"
                aria-label="Portfolio statistics"
                tabIndex={0}
                className="mt-4 overflow-x-auto pb-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="grid min-w-[64rem] grid-cols-6 divide-x divide-border">
                  <div className="pr-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm">YTD Start</p>
                      <HelpTooltip
                        label="YTD Start"
                        content="First recorded portfolio value this year"
                      />
                    </div>
                    <p className="font-medium tabular-nums">{summaryCostBasis}</p>
                  </div>
                  <div className="px-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm">MDD</p>
                      <HelpTooltip
                        label="MDD"
                        content="Largest peak-to-trough decline in USD this year. The date below marks the trough."
                      />
                    </div>
                    <p
                      className={`font-medium tabular-nums ${maxDrawdownPct && maxDrawdownPct > 0 ? 'text-loss' : 'text-muted-foreground'}`}
                    >
                      {formatDrawdown(maxDrawdownPct)}
                    </p>
                    {maxDrawdownDateLabel && (
                      <p className="mt-1 whitespace-nowrap text-[11px] text-muted-foreground">
                        (<time dateTime={maxDrawdownDate!}>{maxDrawdownDateLabel}</time>)
                      </p>
                    )}
                  </div>
                  <div className="px-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm whitespace-nowrap">
                        Current ATH DD
                      </p>
                      <HelpTooltip
                        label="Current ATH DD"
                        content="How far your portfolio is currently below its year-to-date high"
                      />
                    </div>
                    <p
                      className={`font-medium tabular-nums ${
                        summary && currentDrawdownPct && currentDrawdownPct > 0
                          ? 'text-loss'
                          : 'text-muted-foreground'
                      }`}
                    >
                      {formatDrawdown(summary ? currentDrawdownPct : null)}
                    </p>
                    <p className="mt-1 whitespace-nowrap text-[11px] text-muted-foreground">
                      Today (Live)
                    </p>
                  </div>
                  <div className="px-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm">Exposure</p>
                      <HelpTooltip
                        label="Exposure"
                        content="Percentage of portfolio in market-risk assets, excluding stablecoins and cash, including perps"
                      />
                    </div>
                    <p className="font-medium tabular-nums">
                      {exposurePct === undefined ? '-' : `${exposurePct.toFixed(1)}%`}
                    </p>
                  </div>
                  <div className="px-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm">Positions</p>
                      <HelpTooltip
                        label="Positions"
                        content="Number of positions you own, excluding cash, stablecoins, and positions held for others."
                      />
                    </div>
                    <p className="font-medium tabular-nums">{nonCashPositionCount ?? '-'}</p>
                  </div>
                  <div className="pl-4">
                    <div className="flex items-center gap-1">
                      <p className="text-muted-foreground text-sm">YTD P&L</p>
                      <HelpTooltip
                        label="YTD P&L"
                        content="Unrealised profit or loss since the start of the year"
                      />
                    </div>
                    <p className={`font-medium tabular-nums ${summaryPnlColor}`}>
                      {summaryPnl}{' '}
                      {summary && (
                        <span className="text-xs">({formatPercent(summary.unrealizedPnLPct)})</span>
                      )}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      </PageActionHeader>

      {summaryError && (
        <QueryErrorNotice
          subject="portfolio summary"
          hasData={!!summary}
          retrying={summaryFetching}
          onRetry={() => void retrySummary()}
        />
      )}

      {groupOrders.isError && !groupOrders.hasData && (
        <QueryErrorNotice
          subject="portfolio group order"
          hasData={false}
          retrying={groupOrders.isFetching}
          onRetry={() => void groupOrders.refetch()}
        />
      )}

      <div role="status" aria-live="polite" className="sr-only">
        {positionsPending ? 'Loading positions…' : ''}
      </div>
      {positionsPending && (
        <div className="space-y-3" aria-hidden="true">
          {PORTFOLIO_SECTION_SKELETON_KEYS.map((sectionKey) => (
            <div key={sectionKey} className="rounded-md border p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Skeleton className="h-4 w-4 rounded-full" />
                <Skeleton className="h-4 w-24" />
                <div className="ml-auto">
                  <Skeleton className="h-4 w-16" />
                </div>
              </div>
              <div className="space-y-2">
                {PORTFOLIO_ROW_SKELETON_KEYS.map((rowKey) => (
                  <Skeleton key={`${sectionKey}-${rowKey}`} className="h-10 w-full" />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {positionsError && (
        <QueryErrorNotice
          subject="positions"
          hasData={!!positions}
          retrying={positionsFetching}
          onRetry={() => void retryPositions()}
        />
      )}

      {/* The perp controls stay disabled until the setting first loads, and Exposure shows "-",
          so a failed load says why. A failed refresh keeps the loaded value editable instead. */}
      {perpExposureError && !perpExposureLoaded && (
        <QueryErrorNotice
          subject="perp exposure"
          retrying={perpExposureFetching}
          onRetry={() => void retryPerpExposure()}
        />
      )}

      {!positionsPending && !positionsError && (!positions || positions.length === 0) && (
        <div className="py-16 text-center">
          <Wallet className="mx-auto mb-4 h-10 w-10 text-muted-foreground" />
          <h2 className="text-lg font-semibold mb-1">No positions yet</h2>
          <p className="text-sm text-muted-foreground mb-6 max-w-sm mx-auto">
            Add your first crypto, equity, or cash position to start tracking your portfolio value
            and P&L.
          </p>
          <Button onClick={() => setShowAddForm(true)}>
            <Plus className="h-4 w-4 mr-1.5" />
            Add Position
          </Button>
        </div>
      )}

      {isPhone && !positionsPending && ownedPositions.length > 0 && (
        <div className="space-y-4">
          {sections.map((section) => (
            <CollapsibleCard
              key={`mobile-${section.id}`}
              title={`${section.label} (${section.positions.length})`}
              icon={section.icon}
              accentColor={section.accentColor}
              isExpanded={isExpanded(section.id)}
              onToggle={() => toggle(section.id)}
              headerRight={
                <span className="flex shrink-0 flex-col items-end gap-0.5 font-mono text-xs leading-tight tabular-nums">
                  {section.pnlUsd !== null && (
                    <span className={getPnLColorClass(section.pnlUsd)}>
                      {formatCurrency(convertValue(section.pnlUsd), currency, 0)} (
                      {formatPercent(section.pnlPct)})
                    </span>
                  )}
                  <span className="font-semibold text-muted-foreground">
                    {formatCurrency(convertValue(section.total), currency, 0)}
                  </span>
                </span>
              }
              headerExtra={
                section.id === 'equities' ? (
                  <div className="mt-2 flex justify-end">{renderEquityGroupToggle()}</div>
                ) : undefined
              }
            >
              <PositionTable
                positions={section.positions}
                ibkrSyncAnchor={ibkrSyncAnchor}
                tigerSyncAnchor={tigerSyncAnchor}
                currency={currency}
                fxRate={fxRate}
                usdFxRates={usdFxRates}
                sectionPrefix={`mobile-${section.id}`}
                groupBy={section.id === 'equities' ? equityGroupBy : 'storage'}
                groupOrder={groupPreference(section.id)}
                mobileVariant="compact"
                showMobileColumnToggle={false}
                onUpdateNav={
                  section.id === 'equities' ? (p) => setNavAssetId(p.assetId) : undefined
                }
              />
            </CollapsibleCard>
          ))}
        </div>
      )}

      {isPhone && !positionsPending && custodyPositions.length > 0 && (
        <div className="mt-6">
          <div className="mb-2 flex items-center gap-2 px-1">
            <Users className={CUSTODY_CONFIG.iconClass} />
            <h2 className="text-sm font-semibold">Held for Others</h2>
            <HelpTooltip
              label="Held for Others"
              content="Positions you're holding on behalf of other people. Excluded from your net worth and P&L"
            />
            <span className="ml-auto flex shrink-0 flex-col items-end gap-0.5 font-mono text-xs leading-tight tabular-nums">
              {custodyGroupPnL.pnlUsd !== null && (
                <span className={getPnLColorClass(custodyGroupPnL.pnlUsd)}>
                  {formatCurrency(convertValue(custodyGroupPnL.pnlUsd), currency, 0)} (
                  {formatPercent(custodyGroupPnL.pnlPct)})
                </span>
              )}
              <span className="text-sm font-semibold text-muted-foreground">
                {formatCurrency(convertValue(custodyTotal), currency, 0)}
              </span>
            </span>
          </div>
          <PositionTable
            positions={custodyPositions}
            currency={currency}
            fxRate={fxRate}
            usdFxRates={usdFxRates}
            sectionPrefix="mobile-custody"
            groupOrder={groupOrders.preference('custody:storage')}
            mobileVariant="compact"
            showMobileColumnToggle={false}
          />
        </div>
      )}

      <div className="hidden space-y-6 sm:block">
        {!isPhone &&
          !positionsPending &&
          sections.map((section) => (
            <CollapsibleCard
              key={section.id}
              title={`${section.label} (${section.positions.length})`}
              icon={section.icon}
              accentColor={section.accentColor}
              isExpanded={isExpanded(section.id)}
              onToggle={() => toggle(section.id)}
              headerRight={
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:gap-3">
                  {!isExpanded(section.id) && (
                    <span className="hidden text-xs text-muted-foreground sm:inline">
                      {section.positions.length} position
                      {section.positions.length !== 1 ? 's' : ''}
                    </span>
                  )}
                  {section.id === 'cash' && perpExposure <= 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-9 shrink-0 text-xs text-muted-foreground hover:text-foreground sm:h-8"
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePerpDialogOpen();
                      }}
                      disabled={perpExposureActionsDisabled}
                    >
                      <Pencil className="h-3 w-3 mr-1" />
                      Add Perp
                    </Button>
                  )}
                  {section.id === 'equities' && renderEquityGroupToggle('hidden sm:inline-flex')}
                  {section.pnlUsd !== null && (
                    <span
                      className={`shrink-0 font-mono text-sm font-medium tabular-nums ${getPnLColorClass(section.pnlUsd)}`}
                    >
                      <span className="sr-only">Unrealised P and L </span>
                      {formatCurrency(convertValue(section.pnlUsd), currency, 0)} (
                      {formatPercent(section.pnlPct)})
                    </span>
                  )}
                  <span className="shrink-0 text-sm font-semibold text-muted-foreground">
                    {formatCurrency(convertValue(section.total), currency, 0)}
                  </span>
                </div>
              }
              headerExtra={
                <>
                  {section.id === 'equities' && (
                    <div className="mt-2 flex justify-end sm:hidden">
                      {renderEquityGroupToggle()}
                    </div>
                  )}
                  {section.id === 'cash' && perpExposure > 0 && (
                    <div className="mt-1 flex items-center justify-end gap-2">
                      <span className="text-xs text-muted-foreground">
                        Available:{' '}
                        {formatCurrency(convertValue(section.total - perpExposure), currency, 0)}
                      </span>
                      <div className="flex min-h-10 items-center gap-1 text-xs text-muted-foreground">
                        <span>Perp:</span>
                        <HelpTooltip
                          label="Perp Exposure"
                          content="Open perpetual futures position size: adds to your crypto exposure calculation"
                        />{' '}
                        {editingPerpInline ? (
                          <FormattedNumberInput
                            id={PERP_EXPOSURE_INLINE_INPUT_ID}
                            value={perpInput}
                            onValueChange={setPerpInput}
                            onBlur={handlePerpInlineSave}
                            onKeyDown={handlePerpInlineKeyDown}
                            className="h-8 w-28 px-2 text-right font-mono text-xs tabular-nums"
                            aria-label={`Perp exposure in ${currency}`}
                            aria-invalid={!perpInputIsValid}
                            aria-describedby={
                              perpInputShowsError ? PERP_EXPOSURE_INLINE_ERROR_ID : undefined
                            }
                            autoFocus
                          />
                        ) : (
                          <button
                            type="button"
                            className="rounded-sm font-mono tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                            onDoubleClick={handlePerpInlineEdit}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === 'F2') {
                                event.preventDefault();
                                handlePerpInlineEdit();
                              }
                            }}
                            aria-label={`Perp exposure ${formatCurrency(
                              convertValue(perpExposure),
                              currency,
                              0
                            )}. Double-click or press Enter to edit.`}
                            title="Double-click to edit"
                            disabled={perpExposureActionsDisabled}
                          >
                            {formatCurrency(convertValue(perpExposure), currency, 0)}
                          </button>
                        )}
                        {!editingPerpInline && (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground hover:text-foreground"
                              onClick={handlePerpInlineEdit}
                              aria-label="Edit perp exposure"
                              title="Edit perp exposure"
                              disabled={perpExposureActionsDisabled}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-destructive hover:text-destructive"
                              onClick={handlePerpRemove}
                              aria-label="Remove perp exposure"
                              title="Remove perp exposure"
                              disabled={perpExposureActionsDisabled}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                      </div>
                      {editingPerpInline && perpInputShowsError && (
                        <p
                          id={PERP_EXPOSURE_INLINE_ERROR_ID}
                          role="alert"
                          className="text-xs text-destructive"
                        >
                          {PERP_EXPOSURE_ERROR_TEXT}
                        </p>
                      )}
                    </div>
                  )}
                </>
              }
            >
              <PositionTable
                positions={section.positions}
                ibkrSyncAnchor={ibkrSyncAnchor}
                tigerSyncAnchor={tigerSyncAnchor}
                currency={currency}
                fxRate={fxRate}
                usdFxRates={usdFxRates}
                sectionPrefix={section.id}
                groupBy={section.id === 'equities' ? equityGroupBy : 'storage'}
                groupOrder={groupPreference(section.id)}
                onUpdateNav={
                  section.id === 'equities' ? (p) => setNavAssetId(p.assetId) : undefined
                }
              />
            </CollapsibleCard>
          ))}

        {!isPhone && !positionsPending && custodyPositions.length > 0 && (
          <CollapsibleCard
            title={`Held for Others (${custodyPositions.length})`}
            titleHelp={
              <HelpTooltip
                label="Held for Others"
                content="Positions you're holding on behalf of other people. These are excluded from your personal net worth and P&L"
              />
            }
            icon={<Users className={CUSTODY_CONFIG.iconClass} />}
            accentColor={CUSTODY_CONFIG.accentColor}
            isExpanded={isExpanded('custody')}
            onToggle={() => toggle('custody')}
            headerRight={
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:gap-3">
                {!isExpanded('custody') && (
                  <span className="hidden text-xs text-muted-foreground sm:inline">
                    {custodyPositions.length} position{custodyPositions.length !== 1 ? 's' : ''}
                  </span>
                )}
                {custodyGroupPnL.pnlUsd !== null && (
                  <span
                    className={`shrink-0 font-mono text-sm font-medium tabular-nums ${getPnLColorClass(custodyGroupPnL.pnlUsd)}`}
                  >
                    <span className="sr-only">Unrealised P and L </span>
                    {formatCurrency(convertValue(custodyGroupPnL.pnlUsd), currency, 0)} (
                    {formatPercent(custodyGroupPnL.pnlPct)})
                  </span>
                )}
                <span className="shrink-0 text-sm font-semibold text-muted-foreground">
                  {formatCurrency(convertValue(custodyTotal), currency, 0)}
                </span>
              </div>
            }
          >
            <PositionTable
              positions={custodyPositions}
              currency={currency}
              fxRate={fxRate}
              usdFxRates={usdFxRates}
              sectionPrefix="custody"
              groupOrder={groupOrders.preference('custody:storage')}
            />
          </CollapsibleCard>
        )}
      </div>

      <Dialog open={showNativeReconciliation} onOpenChange={setShowNativeReconciliation}>
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Reconcile IBKR Costs</DialogTitle>
            <DialogDescription>Preview, back up, and repair native cost records.</DialogDescription>
          </DialogHeader>
          {showNativeReconciliation && <NativeCostReconciliation />}
        </DialogContent>
      </Dialog>

      <Dialog open={showAddForm} onOpenChange={setShowAddForm}>
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-md max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add Position</DialogTitle>
            <DialogDescription className="sr-only">
              Create a portfolio position manually or import positions from JSON.
            </DialogDescription>
          </DialogHeader>
          <PositionForm
            onSuccess={() => setShowAddForm(false)}
            cryptoCount={sections.find((s) => s.id === 'crypto')?.positions.length ?? 0}
            cashCount={sections.find((s) => s.id === 'cash')?.positions.length ?? 0}
            existingCustodyNames={existingCustodyNames}
          />
        </DialogContent>
      </Dialog>

      {navAsset && (
        <UpdateNavModal
          key={navAsset.id}
          asset={navAsset}
          open
          onClose={() => setNavAssetId(null)}
        />
      )}

      <Dialog open={editingPerp} onOpenChange={setEditingPerp}>
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Perp Exposure</DialogTitle>
            <DialogDescription className="sr-only">
              Edit the total open perpetual futures exposure used in portfolio exposure metrics.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Enter your total open perp position size in USD. This will be added to your crypto
              exposure.
            </p>
            <div className="space-y-1">
              <label htmlFor={PERP_EXPOSURE_INPUT_ID} className="text-sm">
                Position Size (USD)
              </label>
              <FormattedNumberInput
                id={PERP_EXPOSURE_INPUT_ID}
                value={perpInput}
                onValueChange={setPerpInput}
                onKeyDown={handlePerpKeyDown}
                placeholder="0"
                aria-invalid={perpInputShowsError}
                aria-describedby={perpInputShowsError ? PERP_EXPOSURE_ERROR_ID : undefined}
              />
              {perpInputShowsError && (
                <p id={PERP_EXPOSURE_ERROR_ID} className="text-xs text-destructive">
                  {PERP_EXPOSURE_ERROR_TEXT}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              {/* Remove lives here too: without a Cash section, the menu is the only way in. */}
              {perpExposure > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mr-auto text-destructive hover:text-destructive"
                  onClick={handlePerpRemove}
                  disabled={perpExposureActionsDisabled}
                >
                  <Trash2 className="h-4 w-4 mr-1" />
                  Remove
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setEditingPerp(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handlePerpSave}
                disabled={!perpInputIsValid || perpExposureActionsDisabled}
              >
                Save
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={showDeleteAllConfirm} onOpenChange={setShowDeleteAllConfirm}>
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete All Positions</DialogTitle>
            <DialogDescription>
              Are you sure you want to permanently delete {positions?.length === 1 ? '' : 'all '}
              <span className="font-semibold text-foreground">{positions?.length || 0}</span>{' '}
              {positions?.length === 1 ? 'position and its' : 'positions and their'} history? This
              action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowDeleteAllConfirm(false)}
                disabled={deleteAllMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  deleteAllMutation.mutate(undefined, {
                    onSuccess: () => {
                      setShowDeleteAllConfirm(false);
                    },
                  });
                }}
                disabled={deleteAllMutation.isPending}
              >
                {deleteAllMutation.isPending ? 'Deleting…' : 'Delete All Positions'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
