import { describe, expect, it } from 'vitest';
import { tigerApprovalLink, tigerExpiry, tigerLoginFailure, tigerResult } from '../tiger';

const NOW = new Date(2026, 11, 14, 9, 30); // 14 December 2026, local time

describe('Tiger connection display', () => {
  it('opens only an HTTPS approval link', () => {
    const link = 'https://www.example-tiger.test/device?user_code=ABCD-EFGH';
    expect(tigerApprovalLink(link)).toBe(link);
    for (const bad of [null, undefined, '', 'javascript:alert(1)', 'http://example.test', 'x'])
      expect(tigerApprovalLink(bad)).toBeNull();
  });

  it('warns before the access runs out', () => {
    expect(tigerExpiry('2026-12-29', NOW)).toMatchObject({ tone: 'ok' });
    expect(tigerExpiry('2026-12-29', NOW)?.text).toMatch(/^Reconnect by /);
    expect(tigerExpiry('2026-12-19', NOW)).toMatchObject({ tone: 'warning' });
    expect(tigerExpiry('2026-12-19', NOW)?.text).toContain('within 5 days');
    expect(tigerExpiry('2026-12-15', NOW)?.text).toContain('within 1 day');
    expect(tigerExpiry('2026-12-14', NOW)).toEqual({
      tone: 'warning',
      text: 'Reconnect Tiger today to keep the access.',
    });
    expect(tigerExpiry('2026-12-13', NOW)).toMatchObject({ tone: 'error' });
    for (const missing of [null, undefined, '', '2026-12-29T00:00:00Z'])
      expect(tigerExpiry(missing, NOW)).toBeNull();
  });

  it('gives each result code its own next step', () => {
    expect(tigerResult('ok')).toMatchObject({ tone: 'ok' });
    expect(tigerResult('token-expired')?.text).toContain('Reconnect Tiger');
    expect(tigerResult('unsupported')?.text).toContain('stocks and cash only');
    expect(tigerResult('rate-limited')).toMatchObject({ tone: 'warning' });
    expect(tigerResult('a-new-code')).toEqual({
      tone: 'error',
      text: 'The last check failed. Check again later.',
    });
    expect(tigerResult(null)).toBeNull();
  });

  it('explains why a login did not connect', () => {
    expect(tigerLoginFailure('multiple-accounts')).toContain('select only the account');
    expect(tigerLoginFailure('denied')).toContain('not approved');
    expect(tigerLoginFailure('a-new-code')).toBe('The Tiger login did not finish. Start again.');
  });
});
