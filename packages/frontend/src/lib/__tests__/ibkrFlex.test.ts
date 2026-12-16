import { describe, expect, it } from 'vitest';
import {
  daysUntil,
  flexExpiry,
  flexReportDate,
  flexResult,
  normalizeFlexForm,
  validateFlexForm,
} from '../ibkrFlex';

// Fictional values only. A real token never belongs in this public repo.
const TOKEN = 'faketoken1234567890abcdef';
const NOW = new Date(2026, 11, 2, 9, 30); // 2 December 2026, local time

describe('IBKR Flex form checks', () => {
  it('strips spaces a copy brings along, and trims the other fields', () => {
    expect(
      normalizeFlexForm({
        token: ` fake token\n1234 5678 `,
        queryId: ' 123456 ',
        expiresOn: '2027-03-01 ',
      })
    ).toEqual({ token: 'faketoken12345678', queryId: '123456', expiresOn: '2027-03-01' });
  });

  it('accepts the shapes the server accepts', () => {
    expect(validateFlexForm({ token: TOKEN, queryId: '123456', expiresOn: '2027-03-01' })).toEqual(
      {}
    );
  });

  it('names each bad field without repeating its value', () => {
    const errors = validateFlexForm({ token: 'short!', queryId: '12a', expiresOn: '' });
    expect(Object.keys(errors)).toEqual(['token', 'queryId', 'expiresOn']);
    expect(Object.values(errors).join(' ')).not.toMatch(/short!|12a/);
    expect(validateFlexForm({ token: '', queryId: '', expiresOn: '2027-3-1' })).toEqual({
      token: 'Paste the Flex token from IBKR.',
      queryId: 'Enter the query ID from IBKR.',
      expiresOn: 'Enter the expiry date.',
    });
  });
});

describe('IBKR Flex expiry', () => {
  it('counts whole days from the local date', () => {
    expect(daysUntil('2026-12-02', NOW)).toBe(0);
    expect(daysUntil('2026-12-01', NOW)).toBe(-1);
    expect(daysUntil('2027-03-02', NOW)).toBe(90);
  });

  it('warns two weeks before expiry and flags an expired token', () => {
    expect(flexExpiry('2027-03-02', NOW)?.tone).toBe('ok');
    expect(flexExpiry('2026-12-16', NOW)).toMatchObject({
      tone: 'warning',
      text: expect.stringMatching(/^Expires in 14 days/),
    });
    expect(flexExpiry('2026-12-03', NOW)?.text).toMatch(/^Expires in 1 day,/);
    expect(flexExpiry('2026-12-02', NOW)?.text).toMatch(/^Expires today\./);
    expect(flexExpiry('2026-11-30', NOW)).toMatchObject({
      tone: 'error',
      text: expect.stringMatching(/^Expired on/),
    });
    expect(flexExpiry(null, NOW)).toBeNull();
    expect(flexExpiry('not a date', NOW)).toBeNull();
  });
});

describe('IBKR Flex check results', () => {
  it('gives every server result code its own next step', () => {
    const codes = [
      'ok',
      'token-expired',
      'token-invalid',
      'ip-changed',
      'query-invalid',
      'rate-limited',
      'unavailable',
      'rejected',
      'unsupported',
      'account-changed',
      'unreadable',
    ];
    const texts = codes.map((code) => flexResult(code)?.text);
    expect(new Set(texts).size).toBe(codes.length);
    expect(flexResult('ok')?.tone).toBe('ok');
  });

  it('falls back to a generic failure for an unknown or server-side error', () => {
    expect(flexResult('error')).toEqual({
      tone: 'error',
      text: 'The last check failed. Check again later.',
    });
    expect(flexResult('something-new')?.tone).toBe('error');
    expect(flexResult(null)).toBeNull();
  });
});

describe('Flex report date', () => {
  it('names the report by its New York date, not the next day in Asia', () => {
    const newYork = new Intl.DateTimeFormat(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date('2026-12-01T12:00:00.000Z'));
    expect(flexReportDate('2026-12-02T04:59:59.000Z')).toBe(newYork);
  });
});
