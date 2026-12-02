import { describe, expect, it } from 'vitest';
import {
  comparisonSummary,
  flexCheckStatus,
  flexReportDate,
  latestPerReport,
} from '../flexComparison';
import type { FlexComparison } from '../types';

// SYNTHETIC comparisons only.
const DAY = 86_400_000;
const FIRST_CLOSE = Date.parse('2026-12-02T04:59:59.000Z'); // 1 Dec, 23:59:59 in New York

function comparison(
  day: number,
  result: FlexComparison['result'],
  overrides: Partial<FlexComparison['details']> = {}
): FlexComparison {
  const flexAsOf = new Date(FIRST_CLOSE + day * DAY).toISOString();
  return {
    id: `cmp-${day}-${result}`,
    flexAsOf,
    codexAsOf: new Date(FIRST_CLOSE + day * DAY - 7 * 3_600_000).toISOString(),
    result,
    createdAt: flexAsOf,
    details: {
      version: 1,
      tradesBetween: 0,
      compared: { holdings: 3, currencies: 2, executions: 10 },
      counts: { holdings: 0, cash: 0, executions: 0, unexplained: 0 },
      holdings: [],
      cash: [],
      executions: [],
      ...overrides,
    },
  };
}

describe('Flex comparison display', () => {
  it('names the report by its New York date, not the next day in Asia', () => {
    const newYork = new Intl.DateTimeFormat(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date('2026-12-01T12:00:00.000Z'));
    expect(flexReportDate('2026-12-02T04:59:59.000Z')).toBe(newYork);
  });

  it('summarises each result in one line', () => {
    expect(comparisonSummary(comparison(0, 'match'))).toEqual({ tone: 'ok', text: 'Match' });
    expect(comparisonSummary(comparison(0, 'explained', { tradesBetween: 1 })).text).toBe(
      'Explained by 1 trade between the reads'
    );
    expect(comparisonSummary(comparison(0, 'explained', { tradesBetween: 3 })).text).toBe(
      'Explained by 3 trades between the reads'
    );
    expect(
      comparisonSummary(
        comparison(0, 'differs', {
          counts: { holdings: 1, cash: 1, executions: 2, unexplained: 3 },
        })
      )
    ).toEqual({ tone: 'warning', text: 'Differs: 3 unexplained differences' });
  });
});

describe('the 3-day check', () => {
  it('has no status before the first report', () => {
    expect(flexCheckStatus([])).toBeNull();
  });

  it('counts reports in a row, newest first, until one differs', () => {
    expect(flexCheckStatus([comparison(2, 'match'), comparison(1, 'differs')])?.text).toBe(
      '1 of 3 reports in a row without unexplained differences so far.'
    );
    expect(
      flexCheckStatus([comparison(3, 'explained'), comparison(2, 'match'), comparison(1, 'match')])
    ).toEqual({
      tone: 'ok',
      text: 'Passed: the last 3 reports have no unexplained differences.',
    });
  });

  it('warns when the latest report differs, even after a passing run', () => {
    const status = flexCheckStatus([
      comparison(4, 'differs'),
      comparison(3, 'match'),
      comparison(2, 'match'),
      comparison(1, 'match'),
    ]);
    expect(status?.tone).toBe('warning');
  });

  it('counts one report compared twice only once, using its newest comparison', () => {
    const recheck = { ...comparison(2, 'match'), id: 'recheck' };
    const list = [recheck, comparison(2, 'differs'), comparison(1, 'match')];
    expect(latestPerReport(list).map((c) => c.id)).toEqual(['recheck', 'cmp-1-match']);
    expect(flexCheckStatus(list)?.text).toBe(
      '2 of 3 reports in a row without unexplained differences so far.'
    );
  });
});
