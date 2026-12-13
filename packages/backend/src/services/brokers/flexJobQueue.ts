import { logger } from '../../lib/logger.js';

/**
 * Runs IBKR Flex fetches one at a time across the process, never inside an HTTP request.
 * One fetch can take about 75 s, and a large report needs a few hundred MB while parsed.
 * Each user has at most one queued or running fetch, and the queue holds a bounded number.
 * The queue is in memory: a restart drops waiting jobs, and their rows keep the last result.
 */
export const MAX_FLEX_JOBS = 20;

export type EnqueueOutcome = 'queued' | 'already-queued' | 'full';

export class FlexJobQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly pending = new Set<string>();

  constructor(private readonly limit = MAX_FLEX_JOBS) {}

  /** True while `userId` has a fetch waiting or running. */
  has(userId: string): boolean {
    return this.pending.has(userId);
  }

  enqueue(userId: string, job: () => Promise<void>): EnqueueOutcome {
    if (this.pending.has(userId)) return 'already-queued';
    if (this.pending.size >= this.limit) return 'full';
    this.pending.add(userId);
    this.tail = this.tail
      .then(job)
      .catch((error: unknown) => {
        // The class name only: a message could quote a request or a reply.
        logger.error('Broker job failed', {
          name: error instanceof Error ? error.name : typeof error,
        });
      })
      .finally(() => {
        this.pending.delete(userId);
      });
    return 'queued';
  }

  /** Resolves once every job queued so far has finished. */
  idle(): Promise<void> {
    return this.tail;
  }
}

export const flexJobQueue = new FlexJobQueue();

/**
 * Tiger checks get their own queue, so a 75-second Flex fetch never delays them. The queue
 * also keeps one Tiger fetch per user at a time: Tiger may replace the refresh token on
 * every use, and two refreshes at once would make one of them fail.
 */
export const tigerJobQueue = new FlexJobQueue();
