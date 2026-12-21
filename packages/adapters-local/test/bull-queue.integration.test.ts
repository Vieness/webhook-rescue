import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { QueueHandler, QueueItem } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsumerOptions, QueueConsumer } from '../src/index.ts';
import { BullQueue } from '../src/index.ts';

const url = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:6380';
const hangingConsumer = fileURLToPath(new URL('./support/hanging-consumer.ts', import.meta.url));
const item: QueueItem = { destinationId: 'demo_a', eventId: 'evt_1', kind: 'normal' };

describe('BullQueue', () => {
  let name: string;
  let queue: BullQueue;
  let consumers: QueueConsumer[];

  beforeEach(() => {
    name = `test_${randomUUID()}`;
    queue = new BullQueue({ url, name });
    consumers = [];
  });

  afterEach(async () => {
    await Promise.all(consumers.map((consumer) => consumer.close()));
    await queue.close();
    const cleaner = new Queue(name, { connection: { url } });
    await cleaner.obliterate({ force: true });
    await cleaner.close();
  });

  const consume = (handler: QueueHandler, options: Partial<ConsumerOptions> = {}) => {
    consumers.push(queue.consume(handler, { concurrency: 5, ...options }));
  };

  it('hands over exactly what was sent', async () => {
    const received: QueueItem[] = [];
    consume((message) => {
      received.push(message);
      return Promise.resolve({ kind: 'done' });
    });
    await queue.send(item, 0);
    await vi.waitFor(() => {
      expect(received).toEqual([item]);
    });
  });

  it('accepts the same message twice, because core removes duplicates', async () => {
    let count = 0;
    await queue.send(item, 0);
    await queue.send(item, 0);
    consume(() => {
      count += 1;
      return Promise.resolve({ kind: 'done' });
    });
    await vi.waitFor(() => {
      expect(count).toBe(2);
    });
  });

  it('keeps a delayed message back until its time', async () => {
    const receivedAt: number[] = [];
    consume(() => {
      receivedAt.push(Date.now());
      return Promise.resolve({ kind: 'done' });
    });
    const sentAt = Date.now();
    await queue.send(item, 400);
    await vi.waitFor(
      () => {
        expect(receivedAt).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
    expect((receivedAt[0] ?? 0) - sentAt).toBeGreaterThanOrEqual(390);
  });

  it('returns a message as often as the handler asks without using up its receives', async () => {
    let count = 0;
    const returns = settings.maxReceiveCount + 5;
    consume(() => {
      count += 1;
      return Promise.resolve(count <= returns ? { kind: 'return', delayMs: 1 } : { kind: 'done' });
    });
    await queue.send(item, 0);
    await vi.waitFor(
      () => {
        expect(count).toBe(returns + 1);
      },
      { timeout: 10_000 },
    );
    expect(await queue.countDeadLetters()).toBe(0);
  });

  it('keeps a message that always breaks the handler and lets a person send it again', async () => {
    let count = 0;
    let broken = true;
    consume(
      () => {
        count += 1;
        return broken
          ? Promise.reject(new Error('database is down'))
          : Promise.resolve({ kind: 'done' });
      },
      { infrastructureRetryMs: 1 },
    );
    await queue.send(item, 0);
    await vi.waitFor(
      async () => {
        expect(await queue.countDeadLetters()).toBe(1);
      },
      { timeout: 10_000 },
    );
    expect(count).toBe(settings.maxReceiveCount);
    broken = false;
    await queue.redriveDeadLetters();
    await vi.waitFor(async () => {
      expect(count).toBe(settings.maxReceiveCount + 1);
      expect(await queue.countDeadLetters()).toBe(0);
    });
  });

  it('hands a message to another worker after the first one crashed', async () => {
    const crashing = spawn(process.execPath, [hangingConsumer, url, name], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await queue.send(item, 0);
    await once(crashing.stdout, 'data');
    crashing.kill('SIGKILL');
    await once(crashing, 'exit');
    const received: QueueItem[] = [];
    consume(
      (message) => {
        received.push(message);
        return Promise.resolve({ kind: 'done' });
      },
      { crashDetectionMs: 500 },
    );
    await vi.waitFor(
      () => {
        expect(received).toEqual([item]);
      },
      { timeout: 10_000 },
    );
  });

  it('refuses delays the queue cannot keep', async () => {
    await expect(queue.send(item, settings.maxQueueDelayMs + 1)).rejects.toThrow('out of range');
    await expect(queue.send(item, -1)).rejects.toThrow('out of range');
  });

  it('reports quickly that Redis is unavailable', async () => {
    const unavailable = new BullQueue({ url: 'redis://127.0.0.1:1', name });
    const startedAt = Date.now();
    await expect(unavailable.send(item, 0)).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(settings.queueSendTimeoutMs + 1_000);
    await unavailable.close().catch(() => undefined);
  });
});
