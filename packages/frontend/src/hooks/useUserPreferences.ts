import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/lib/toast';
import { api } from '@/lib/api';
import type { UpdateUserPreferencesData, UserPreferences } from '@/lib/types';

export const USER_PREFERENCES_QUERY_KEY = ['user', 'preferences'] as const;

function changedFields(
  preferences: UserPreferences,
  updates: UpdateUserPreferencesData
): Partial<UserPreferences> {
  // The default broker sync hour is derived from the timezone: it changes with it.
  const keys = Object.keys(updates).flatMap((key) =>
    key === 'snapshotTimezone' && preferences.brokerSyncDefaultHour !== undefined
      ? [key, 'brokerSyncDefaultHour']
      : [key]
  );
  return Object.fromEntries(keys.map((key) => [key, preferences[key as keyof UserPreferences]]));
}

/** The toast texts of one Settings control that saves a preference. */
export interface PreferenceFeedback {
  saved: string;
  failed: string;
}

const SNAPSHOT_FEEDBACK: PreferenceFeedback = {
  saved: 'Snapshot schedule saved',
  failed: "Couldn't save snapshot schedule",
};

/** The signed-in user's server-backed app preferences. */
export function useUserPreferences() {
  return useQuery({
    queryKey: USER_PREFERENCES_QUERY_KEY,
    queryFn: api.getUserPreferences,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
  });
}

/**
 * Optimistic update with rollback so the Settings selects feel instant.
 * The global MutationCache.onError toast still fires on failure; success
 * gets its own confirmation here because a silent save is easy to miss.
 */
export function useUpdateUserPreferences(feedback: PreferenceFeedback = SNAPSHOT_FEEDBACK) {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { failureTitle: feedback.failed },
    mutationFn: (data: UpdateUserPreferencesData) => api.updateUserPreferences(data),
    onMutate: async (data) => {
      await queryClient.cancelQueries({ queryKey: USER_PREFERENCES_QUERY_KEY });
      const previous = queryClient.getQueryData<UserPreferences>(USER_PREFERENCES_QUERY_KEY);
      if (previous) {
        queryClient.setQueryData<UserPreferences>(USER_PREFERENCES_QUERY_KEY, {
          ...previous,
          ...data,
        });
      }
      return { previous };
    },
    onError: (_error, data, context) => {
      if (context?.previous) {
        const previous = context.previous;
        queryClient.setQueryData<UserPreferences>(USER_PREFERENCES_QUERY_KEY, (current) =>
          current ? { ...current, ...changedFields(previous, data) } : previous
        );
      }
    },
    onSuccess: async (saved, data) => {
      await queryClient.cancelQueries({ queryKey: USER_PREFERENCES_QUERY_KEY });
      queryClient.setQueryData<UserPreferences>(USER_PREFERENCES_QUERY_KEY, (current) =>
        current ? { ...current, ...changedFields(saved, data) } : saved
      );
      toast.success(feedback.saved);
    },
  });
}
