import { useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { calculateDatedDrawdownStats, getDateRange } from '@/lib/chartUtils';
import { portfolioTimeline, type PortfolioMilestone } from '@/lib/portfolioHistory';
import type { CreatePositionData, Position, ProviderName, UpdatePositionData } from '@/lib/types';

const portfolioFocusRefreshOptions = {
  refetchOnWindowFocus: true,
  refetchOnReconnect: true,
} as const;

export function usePositions() {
  return useQuery({
    queryKey: ['positions'],
    queryFn: api.getPositions,
    ...portfolioFocusRefreshOptions,
  });
}

export function usePositionHistory(positionId: string | null | undefined) {
  return useQuery({
    queryKey: ['positions', positionId, 'history'],
    queryFn: () => api.getPositionHistory(positionId!),
    enabled: !!positionId,
    ...portfolioFocusRefreshOptions,
  });
}

export function usePositionCostChanges(positionId: string | null | undefined) {
  return useQuery({
    queryKey: ['positions', positionId, 'cost-changes'],
    queryFn: () => api.getPositionCostChanges(positionId!),
    enabled: !!positionId,
    ...portfolioFocusRefreshOptions,
  });
}

export function usePortfolioSummary() {
  return useQuery({
    queryKey: ['portfolio', 'summary'],
    queryFn: api.getPositionSummary,
    ...portfolioFocusRefreshOptions,
  });
}

export function useFxRates() {
  return useQuery({
    queryKey: ['fx', 'rates'],
    queryFn: api.getFxRates,
    staleTime: 60 * 60 * 1000,
    ...portfolioFocusRefreshOptions,
  });
}

export function useTopPerformers(limit = 5) {
  return useQuery({
    queryKey: ['portfolio', 'performers', 'top', limit],
    queryFn: () => api.getTopPerformers(limit),
    ...portfolioFocusRefreshOptions,
  });
}

export function useWorstPerformers(limit = 5) {
  return useQuery({
    queryKey: ['portfolio', 'performers', 'worst', limit],
    queryFn: () => api.getWorstPerformers(limit),
    ...portfolioFocusRefreshOptions,
  });
}

export function useCreatePosition() {
  const queryClient = useQueryClient();

  return useMutation({
    // PositionForm shows the failure inline.
    meta: { showsOwnError: true },
    mutationFn: (data: CreatePositionData) => api.createPosition(data),
    onSuccess: (_, data) => {
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      if (data.fundingCashPositionId) {
        queryClient.invalidateQueries({ queryKey: ['positions', data.fundingCashPositionId] });
        queryClient.invalidateQueries({
          queryKey: ['positions', data.fundingCashPositionId, 'history'],
        });
      }
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

export function useUpdatePosition() {
  const queryClient = useQueryClient();

  return useMutation({
    // PositionForm shows the failure inline.
    meta: { showsOwnError: true },
    mutationFn: ({ id, data }: { id: string; data: UpdatePositionData }) =>
      api.updatePosition(id, data),
    onSuccess: (_, { id, data }) => {
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      queryClient.invalidateQueries({ queryKey: ['positions', id] });
      queryClient.invalidateQueries({ queryKey: ['positions', id, 'history'] });
      if (data.fundingCashPositionId) {
        queryClient.invalidateQueries({ queryKey: ['positions', data.fundingCashPositionId] });
        queryClient.invalidateQueries({
          queryKey: ['positions', data.fundingCashPositionId, 'history'],
        });
      }
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

export function useCancelPositionHistory() {
  const queryClient = useQueryClient();

  return useMutation({
    // The Cancel History Entry dialog shows the failure inline.
    meta: { showsOwnError: true },
    mutationFn: ({ id, historyId }: { id: string; historyId: string }) =>
      api.cancelPositionHistory(id, historyId),
    onSuccess: (position, { id }) => {
      queryClient.setQueryData(['positions', id], position);
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      queryClient.invalidateQueries({ queryKey: ['positions', id, 'history'] });
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

export function useDeletePosition() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { failureTitle: "Couldn't delete position" },
    mutationFn: (id: string) => api.deletePosition(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ['positions'] });
      const previous = queryClient.getQueryData<Position[]>(['positions']);
      queryClient.setQueryData<Position[]>(['positions'], (old) =>
        old ? old.filter((p) => p.id !== id) : []
      );
      return { previous };
    },
    onError: (_err, _id, context) => {
      if (context?.previous) {
        queryClient.setQueryData(['positions'], context.previous);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

export function useDeleteAllPositions() {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { failureTitle: "Couldn't delete positions" },
    mutationFn: () => api.deleteAllPositions(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['positions'] });
      queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    },
  });
}

export function usePerformanceHistory(params?: {
  days?: number;
  from?: string;
  to?: string;
  all?: boolean;
}) {
  return useQuery({
    queryKey: ['portfolio', 'performance', params],
    queryFn: () => api.getPerformanceHistory(params),
    staleTime: 5 * 60 * 1000,
    ...portfolioFocusRefreshOptions,
  });
}

/**
 * Value and drawdown stats over YTD snapshots plus the live portfolio value.
 * MDD is the largest peak-to-trough decline, Current ATH DD is the current
 * decline from the YTD high, and MDD (1D) is the largest day-over-day decline.
 * Percentages are scale-invariant, so the same values apply whether the page
 * shows net worth or portfolio totals.
 */
export function useDrawdownStats(liveValueUsd: number, liveTimestamp?: string) {
  const ytdRange = useMemo(() => getDateRange('YTD'), []);
  const { data: perfHistory } = usePerformanceHistory(ytdRange);

  return useMemo(() => {
    const timeline = portfolioTimeline(
      perfHistory ?? [],
      liveValueUsd,
      liveTimestamp ?? new Date().toISOString()
    );
    const stats = calculateDatedDrawdownStats(timeline);
    const milestones: PortfolioMilestone[] = [];
    if (stats.athPoint) milestones.push({ ...stats.athPoint, kind: 'ath' });
    if (stats.maxDrawdownPoint) {
      milestones.push({
        ...stats.maxDrawdownPoint,
        kind: 'mdd',
        drawdownPct: stats.maxDrawdownPct,
      });
    }
    if (stats.maxDailyDrawdownPoint) {
      milestones.push({
        ...stats.maxDailyDrawdownPoint,
        kind: 'daily',
        drawdownPct: stats.maxDailyDrawdownPct,
      });
    }
    const livePoint = timeline.find((point) => point.isLive);
    if (livePoint)
      milestones.push({ ...livePoint, kind: 'live', drawdownPct: stats.currentDrawdownPct });

    return {
      ytdAthUsd: stats.athValue,
      ytdAthDate: stats.athPoint?.timestamp ?? null,
      currentDrawdownPct: stats.currentDrawdownPct,
      maxDrawdownPct: stats.maxDrawdownPct,
      maxDrawdownDate: stats.maxDrawdownPoint?.timestamp ?? null,
      maxDailyDrawdownPct: stats.maxDailyDrawdownPct,
      maxDailyDrawdownDate: stats.maxDailyDrawdownPoint?.timestamp ?? null,
      milestones,
    };
  }, [perfHistory, liveValueUsd, liveTimestamp]);
}

export function useInvestors() {
  return useQuery({
    queryKey: ['investors'],
    queryFn: api.getInvestors,
  });
}

export function useBenchmarkHistory(
  provider: ProviderName,
  providerAssetId: string,
  days: number,
  enabled = true
) {
  return useQuery({
    queryKey: ['benchmark', 'history', provider, providerAssetId, days],
    queryFn: () => api.getBenchmarkHistory({ provider, providerAssetId, days }),
    enabled: enabled && !!providerAssetId,
    staleTime: 5 * 60 * 1000,
    ...portfolioFocusRefreshOptions,
  });
}
