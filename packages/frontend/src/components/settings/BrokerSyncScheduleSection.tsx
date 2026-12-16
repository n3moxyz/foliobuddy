import { useMemo } from 'react';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { HelpTooltip } from '@/components/ui/HelpTooltip';
import { QueryErrorNotice } from '@/components/ui/QueryErrorNotice';
import {
  useUpdateUserPreferences,
  useUserPreferences,
  type PreferenceFeedback,
} from '@/hooks/useUserPreferences';
import {
  DEFAULT_SNAPSHOT_TIMEZONE,
  describeNextSnapshot,
  formatHourLabel,
  formatTimeZoneLabel,
  SNAPSHOT_HOUR_OPTIONS,
} from '@/lib/snapshotPreferences';

const FEEDBACK: PreferenceFeedback = {
  saved: 'Broker sync time saved',
  failed: "Couldn't save broker sync time",
};
/** The Select value that stores null: the app default hour. */
const DEFAULT_VALUE = 'default';

/**
 * Settings → "Broker Sync": the local hour, in the snapshot timezone, at which FolioBuddy
 * syncs each connected broker once a day. The default is chosen by the server.
 */
export function BrokerSyncScheduleSection() {
  const { data, isPending, isFetching, isError, refetch } = useUserPreferences();
  const update = useUpdateUserPreferences(FEEDBACK);

  const zone = data?.snapshotTimezone ?? DEFAULT_SNAPSHOT_TIMEZONE;
  const chosen = data?.brokerSyncHour ?? null;
  const defaultHour = data?.brokerSyncDefaultHour ?? null;
  const hour = chosen ?? defaultHour;
  const next = useMemo(
    () => (hour == null ? null : describeNextSnapshot(hour, zone)),
    [hour, zone]
  );

  return (
    <div>
      <h2 className="mb-1 text-base font-semibold">Broker Sync</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        When FolioBuddy syncs your connected IBKR and Tiger accounts each day
      </p>

      <div className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-1.5">
              <Label htmlFor="broker-sync-hour">Sync Time</Label>
              <HelpTooltip
                label="Sync Time"
                content="Each day at this local time, FolioBuddy reads each connected broker. It saves routine changes to shares, average costs and cash by itself. Anything else waits for your review on the broker group in Portfolio. The default waits until IBKR has built the report for the last US trading day."
              />
            </div>
            <p className="text-sm text-muted-foreground">
              Local time in your snapshot timezone, {formatTimeZoneLabel(zone)}
            </p>
          </div>
          {isPending ? (
            <Skeleton className="h-11 w-full sm:h-10 sm:w-[180px]" />
          ) : (
            <Select
              value={chosen == null ? DEFAULT_VALUE : String(chosen)}
              disabled={isError}
              onValueChange={(value) => {
                if (update.isPending) return;
                update.mutate({ brokerSyncHour: value === DEFAULT_VALUE ? null : Number(value) });
              }}
            >
              <SelectTrigger
                id="broker-sync-hour"
                aria-disabled={update.isPending}
                className="w-full sm:w-[180px] aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_VALUE}>
                  {defaultHour == null ? 'Default' : `Default (${formatHourLabel(defaultHour)})`}
                </SelectItem>
                {SNAPSHOT_HOUR_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={String(option.value)}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {isError && (
          <QueryErrorNotice
            subject="your broker sync time"
            hasData={!!data}
            retrying={isFetching}
            onRetry={() => void refetch()}
          />
        )}

        {!isPending && !isError && next && (
          <div className="rounded-md bg-muted p-3">
            <p className="text-sm">
              Next sync: {next.isToday ? 'today' : 'tomorrow'} at{' '}
              <span className="font-mono">{next.local}</span> {formatTimeZoneLabel(zone)} time
              {next.viewer !== next.local && (
                <span className="text-muted-foreground">
                  {' '}
                  · <span className="font-mono">{next.viewer}</span> your time
                </span>
              )}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              FolioBuddy starts within the hour after this time, and syncs each broker once a day.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
