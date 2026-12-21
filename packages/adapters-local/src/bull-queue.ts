import { setTimeout as sleep } from 'node:timers/promises';
import type { Queue, QueueHandler, QueueItem } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import type { Job } from 'bullmq';
import { Queue as BullMqQueue, DelayedError, Worker } from 'bullmq';

export type BullQueueOptions = {
  url: string;
  name?: string;
  onError?: (error: Error) => void;
};

export type ConsumerOptions = {
  concurrency: number;
  infrastructureRetryMs?: number;
  crashDetectionMs?: number;
};

export type QueueConsumer = { close: () => Promise<void> };

export class BullQueue implements Queue {
  readonly #name: string;
  readonly #url: string;
  readonly #onError: (error: Error) => void;
  readonly #queue: BullMqQueue<QueueItem>;

  constructor(options: BullQueueOptions) {
    this.#name = options.name ?? 'deliveries';
    this.#url = options.url;
    this.#onError = options.onError ?? (() => undefined);
    this.#queue = new BullMqQueue<QueueItem>(this.#name, {
      connection: { url: this.#url, maxRetriesPerRequest: 1 },
      defaultJobOptions: {
        attempts: settings.maxReceiveCount,
        backoff: { type: 'infrastructure' },
        removeOnComplete: true,
        removeOnFail: { age: settings.deadLetterRetentionMs / 1000 },
      },
    });
    this.#queue.on('error', this.#onError);
  }

  async send(item: QueueItem, delayMs: number): Promise<void> {
    if (delayMs < 0 || delayMs > settings.maxQueueDelayMs) {
      throw new Error(`Queue delay ${String(delayMs)} is out of range`);
    }
    const timeout = new AbortController();
    const adding = this.#queue.add('delivery', item, { delay: delayMs });
    adding.catch(() => undefined);
    try {
      await Promise.race([
        adding,
        sleep(settings.queueSendTimeoutMs, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('Queue did not accept the message in time');
        }),
      ]);
    } finally {
      timeout.abort();
    }
  }

  consume(handler: QueueHandler, options: ConsumerOptions): QueueConsumer {
    const infrastructureRetryMs = options.infrastructureRetryMs ?? settings.infrastructureRetryMs;
    const crashDetectionMs = options.crashDetectionMs ?? settings.leaseDurationMs;
    const process = async (job: Job<QueueItem>, token?: string) => {
      const result = await handler(job.data);
      if (result.kind === 'return') {
        await job.moveToDelayed(Date.now() + result.delayMs, token);
        throw new DelayedError();
      }
    };
    const worker = new Worker<QueueItem>(this.#name, process, {
      connection: { url: this.#url, maxRetriesPerRequest: null },
      concurrency: options.concurrency,
      lockDuration: crashDetectionMs,
      stalledInterval: crashDetectionMs,
      maxStalledCount: settings.maxReceiveCount,
      settings: { backoffStrategy: () => infrastructureRetryMs },
    });
    worker.on('error', this.#onError);
    return { close: () => worker.close() };
  }

  async countDeadLetters(): Promise<number> {
    return this.#queue.getFailedCount();
  }

  async redriveDeadLetters(): Promise<void> {
    await this.#queue.retryJobs({ state: 'failed' });
  }

  async close(): Promise<void> {
    await this.#queue.close();
  }
}
