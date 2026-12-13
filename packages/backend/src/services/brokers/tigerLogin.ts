import { logger } from '../../lib/logger.js';
import type { TigerDeviceLogin, TigerDevicePoll, TigerGrant } from './tigerAuth.js';
import { TigerOAuthError, type TigerOAuthFailure } from './tigerOAuth.js';

/**
 * Tiger device logins in progress. The owner starts one in Settings, approves it on Tiger's
 * site, and this module polls Tiger until the tokens arrive. No HTTP request waits for that.
 *
 * The state is in memory. A restart drops every login in progress, and the owner starts
 * again. A device code is a secret, so it stays here: Settings gets only the short code and
 * Tiger's approval link.
 */
export const MAX_TIGER_LOGINS = 20;
/** Settings shows why a login failed for this long, unless a new login starts first. */
export const TIGER_LOGIN_FAILURE_TTL_MS = 10 * 60_000;
/** Tiger's answer to polling too fast: wait this much longer between polls (RFC 8628). */
const SLOW_DOWN_MS = 5_000;
/** Polls that fail in a row (Tiger unreachable or busy) before the login gives up. */
const MAX_POLL_FAILURES = 5;
/** One user starts at most one new login in this time, so no one makes the server flood Tiger. */
export const TIGER_LOGIN_START_COOLDOWN_MS = 15_000;

/** Why a login did not connect. Fixed codes only, never broker text. */
export type TigerLoginFailure =
  | TigerOAuthFailure
  | 'no-account'
  | 'multiple-accounts'
  | 'account-changed'
  | 'error';

export type TigerLoginView =
  | { state: 'pending'; userCode: string; verificationUri: string; expiresAt: string }
  | { state: 'failed'; reason: TigerLoginFailure };

export type TigerLoginStart = TigerLoginView | 'full' | 'starting' | 'cooldown' | 'cancelled';

export interface TigerLoginDeps {
  start(clientId: string): Promise<TigerDeviceLogin>;
  poll(login: TigerDeviceLogin, clientId: string): Promise<TigerDevicePoll>;
  /**
   * Saves an approved login. Anything but `ok` means nothing was saved. `current` turns
   * false when the user cancels: `complete` checks it right before it saves, and answers
   * `cancelled` without saving.
   */
  complete(
    userId: string,
    grant: TigerGrant,
    current: () => boolean
  ): Promise<'ok' | 'cancelled' | TigerLoginFailure>;
  /** Revokes the tokens of a login that was cancelled or could not be saved. */
  revoke(clientId: string, refreshToken: string): Promise<boolean>;
  clock: { now(): number; sleep(ms: number): Promise<void> };
}

type Entry =
  | { state: 'pending'; clientId: string; login: TigerDeviceLogin; deadline: number }
  | { state: 'failed'; reason: TigerLoginFailure; until: number };

const failureOf = (error: unknown): TigerLoginFailure =>
  error instanceof TigerOAuthError ? error.reason : 'error';
const isTransient = (reason: TigerLoginFailure) =>
  reason === 'unavailable' || reason === 'rate-limited';

export class TigerLoginManager {
  private readonly entries = new Map<string, Entry>();
  /** Starts in flight. A cancel removes the marker, and the start then drops its login. */
  private readonly starting = new Map<string, symbol>();
  private readonly running = new Set<Promise<void>>();
  /** Saves in flight. A cancel waits for them, so a disconnect deletes what they saved. */
  private readonly completing = new Map<string, Promise<void>>();
  private readonly lastStart = new Map<string, number>();

  constructor(
    private readonly deps: TigerLoginDeps,
    private readonly limit = MAX_TIGER_LOGINS
  ) {}

  /** The user's login in progress, or why the last one failed. */
  status(userId: string): TigerLoginView | null {
    const entry = this.entries.get(userId);
    if (!entry) return null;
    const now = this.deps.clock.now();
    if (entry.state === 'failed') {
      if (now < entry.until) return { state: 'failed', reason: entry.reason };
      this.entries.delete(userId);
      return null;
    }
    if (now >= entry.deadline) return { state: 'failed', reason: 'login-expired' };
    return {
      state: 'pending',
      userCode: entry.login.userCode,
      verificationUri: entry.login.verificationUri,
      expiresAt: new Date(entry.deadline).toISOString(),
    };
  }

  /**
   * Starts a device login, or returns the one already waiting for approval. `full` means
   * too many logins are waiting. `starting` means this user's start is still in flight.
   * `cooldown` means this user started a login a moment ago. `cancelled` means the user
   * cancelled while Tiger was answering.
   */
  async start(userId: string, clientId: string): Promise<TigerLoginStart> {
    const current = this.status(userId);
    if (current?.state === 'pending') return current;
    if (this.starting.has(userId)) return 'starting';
    this.forgetExpired();
    const now = this.deps.clock.now();
    if (now - (this.lastStart.get(userId) ?? -Infinity) < TIGER_LOGIN_START_COOLDOWN_MS)
      return 'cooldown';
    if (this.pendingCount() + this.starting.size >= this.limit) return 'full';
    this.lastStart.set(userId, now);
    const marker = Symbol('start');
    this.starting.set(userId, marker);
    let entry: Entry & { state: 'pending' };
    try {
      const login = await this.deps.start(clientId);
      // Cancelled while Tiger answered. The device code is never polled, so it just expires.
      if (this.starting.get(userId) !== marker) return 'cancelled';
      entry = {
        state: 'pending',
        clientId,
        login,
        deadline: this.deps.clock.now() + login.expiresInMs,
      };
    } finally {
      if (this.starting.get(userId) === marker) this.starting.delete(userId);
    }
    this.entries.set(userId, entry);
    const run = this.run(userId, entry).finally(() => this.running.delete(run));
    this.running.add(run);
    return this.status(userId)!;
  }

  /**
   * Stops the user's login. Tokens that still arrive for it are revoked, never saved.
   * Resolves after any save already in flight has finished, so the caller sees its result.
   */
  async cancel(userId: string): Promise<void> {
    this.entries.delete(userId);
    this.starting.delete(userId);
    await this.completing.get(userId);
  }

  /** For tests. */
  resetCooldowns(): void {
    this.lastStart.clear();
  }

  /** Resolves once every login started so far has finished. For tests. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  private pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.state === 'pending') count += 1;
    return count;
  }

  private forgetExpired(): void {
    for (const userId of [...this.entries.keys()]) this.status(userId);
    const now = this.deps.clock.now();
    for (const [userId, at] of this.lastStart)
      if (now - at >= TIGER_LOGIN_START_COOLDOWN_MS) this.lastStart.delete(userId);
  }

  private fail(userId: string, entry: Entry, reason: TigerLoginFailure): void {
    // A login the user cancelled or restarted leaves no failure behind.
    if (this.entries.get(userId) !== entry) return;
    logger.warn('Tiger login did not connect', { reason });
    this.entries.set(userId, {
      state: 'failed',
      reason,
      until: this.deps.clock.now() + TIGER_LOGIN_FAILURE_TTL_MS,
    });
  }

  private async run(userId: string, entry: Entry & { state: 'pending' }): Promise<void> {
    const { clock } = this.deps;
    const current = () => this.entries.get(userId) === entry;
    let intervalMs = entry.login.intervalMs;
    let failures = 0;
    try {
      for (;;) {
        await clock.sleep(intervalMs);
        if (!current()) return;
        if (clock.now() >= entry.deadline) return this.fail(userId, entry, 'login-expired');
        let poll: TigerDevicePoll;
        try {
          poll = await this.deps.poll(entry.login, entry.clientId);
          failures = 0;
        } catch (error) {
          const reason = failureOf(error);
          failures += 1;
          if (isTransient(reason) && failures < MAX_POLL_FAILURES) continue;
          return this.fail(userId, entry, reason);
        }
        if (poll.status === 'slow-down') intervalMs += SLOW_DOWN_MS;
        if (poll.status !== 'granted') continue;
        const finishing = this.finish(userId, entry, poll.grant, current);
        this.completing.set(userId, finishing);
        try {
          return await finishing;
        } finally {
          if (this.completing.get(userId) === finishing) this.completing.delete(userId);
        }
      }
    } catch (error) {
      // The class name only: a message could quote a request or a reply.
      logger.error('Tiger login failed unexpectedly', {
        name: error instanceof Error ? error.name : typeof error,
      });
      this.fail(userId, entry, 'error');
    }
  }

  private async finish(
    userId: string,
    entry: Entry & { state: 'pending' },
    grant: TigerGrant,
    current: () => boolean
  ): Promise<void> {
    let outcome: 'ok' | TigerLoginFailure | 'cancelled' = 'cancelled';
    try {
      if (current()) outcome = await this.deps.complete(userId, grant, current);
    } catch (error) {
      outcome = failureOf(error);
    }
    if (outcome === 'ok') {
      if (current()) this.entries.delete(userId);
      return;
    }
    // Nothing was saved, so no one holds these tokens. Revoke them at Tiger.
    await this.deps.revoke(entry.clientId, grant.refreshToken).catch(() => false);
    if (outcome !== 'cancelled') this.fail(userId, entry, outcome);
  }
}
