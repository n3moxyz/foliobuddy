import type { FlexTone } from './ibkrFlex';
import type { FlexComparison } from './types';

/**
 * Display rules for the Flex vs Codex check (Phase 2 step 3 of
 * docs/plans/2026-12-01-read-only-broker-connectors.md). The check passes once this many
 * reports in a row have no unexplained difference.
 */
export const FLEX_CHECK_REPORTS = 3;

// A Flex report closes at 23:59:59 US/Eastern. In Asia that instant is already the next
// day, so the report's own date must be read in New York.
const REPORT_DATE = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'America/New_York',
});

export function flexReportDate(flexAsOf: string): string {
  return REPORT_DATE.format(new Date(flexAsOf));
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function differenceCount(comparison: FlexComparison): number {
  const { counts } = comparison.details;
  return counts.holdings + counts.cash + counts.executions;
}

/** One line per comparison. */
export function comparisonSummary(comparison: FlexComparison): { tone: FlexTone; text: string } {
  if (comparison.result === 'match') return { tone: 'ok', text: 'Match' };
  if (comparison.result === 'explained')
    return {
      tone: 'ok',
      text: `Explained by ${plural(comparison.details.tradesBetween, 'trade')} between the reads`,
    };
  const unexplained = comparison.details.counts.unexplained;
  return { tone: 'warning', text: `Differs: ${plural(unexplained, 'unexplained difference')}` };
}

/** The newest comparison of each report, newest report first. The list arrives sorted. */
export function latestPerReport(comparisons: FlexComparison[]): FlexComparison[] {
  const seen = new Set<string>();
  return comparisons.filter((c) => !seen.has(c.flexAsOf) && seen.add(c.flexAsOf));
}

/** Where the 3-day check stands, from the newest reports back. Null before any report. */
export function flexCheckStatus(
  comparisons: FlexComparison[]
): { tone: FlexTone; text: string } | null {
  const reports = latestPerReport(comparisons);
  if (reports.length === 0) return null;
  const firstFailure = reports.findIndex((c) => c.result === 'differs');
  const streak = firstFailure === -1 ? reports.length : firstFailure;
  if (streak >= FLEX_CHECK_REPORTS)
    return {
      tone: 'ok',
      text: `Passed: the last ${streak} reports have no unexplained differences.`,
    };
  if (streak === 0)
    return {
      tone: 'warning',
      text: 'The latest report has unexplained differences. Review them below.',
    };
  return {
    tone: 'ok',
    text: `${streak} of ${FLEX_CHECK_REPORTS} reports in a row without unexplained differences so far.`,
  };
}
