import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../lib/logger.js', () => ({ logger }));

const { FlexJobQueue } = await import('../services/brokers/flexJobQueue.js');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describe('FlexJobQueue', () => {
  beforeEach(() => vi.clearAllMocks());

  it('runs one job at a time across users, in order', async () => {
    const queue = new FlexJobQueue();
    const order: string[] = [];
    const first = deferred();
    queue.enqueue('alice', async () => {
      order.push('alice:start');
      await first.promise;
      order.push('alice:end');
    });
    queue.enqueue('bob', async () => {
      order.push('bob:start');
    });
    await vi.waitFor(() => expect(order).toEqual(['alice:start']));
    first.resolve();
    await queue.idle();
    expect(order).toEqual(['alice:start', 'alice:end', 'bob:start']);
  });

  it('keeps one job per user and frees the slot when it ends', async () => {
    const queue = new FlexJobQueue();
    const job = vi.fn(async () => {});
    expect(queue.enqueue('alice', job)).toBe('queued');
    expect(queue.has('alice')).toBe(true);
    expect(queue.enqueue('alice', job)).toBe('already-queued');
    await queue.idle();
    expect(job).toHaveBeenCalledTimes(1);
    expect(queue.has('alice')).toBe(false);
    expect(queue.enqueue('alice', job)).toBe('queued');
    await queue.idle();
  });

  it('refuses new users once the queue is full', async () => {
    const queue = new FlexJobQueue(2);
    const hold = deferred();
    queue.enqueue('a', () => hold.promise);
    queue.enqueue('b', async () => {});
    expect(queue.enqueue('c', async () => {})).toBe('full');
    hold.resolve();
    await queue.idle();
    expect(queue.enqueue('c', async () => {})).toBe('queued');
    await queue.idle();
  });

  it('survives a failing job and logs only its class name', async () => {
    const queue = new FlexJobQueue();
    const next = vi.fn(async () => {});
    queue.enqueue('alice', async () => {
      throw new RangeError('reply quoted token=faketoken1234567890abcdef');
    });
    queue.enqueue('bob', next);
    await queue.idle();
    expect(next).toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Broker job failed', { name: 'RangeError' });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('faketoken');
  });
});
