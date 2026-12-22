import type { BullQueue, QueueConsumer } from '@webhook-rescue/adapters-local';
import type { DeliverDependencies, DeliveryReport, MessageRef } from '@webhook-rescue/core';
import { deliver } from '@webhook-rescue/core';

export type LogEntry = { level: 'info' | 'warn' | 'error'; message: string } & Record<
  string,
  unknown
>;

export type WorkerOptions = Omit<DeliverDependencies, 'queue' | 'report'> & {
  queue: BullQueue;
  concurrency: number;
  infrastructureRetryMs?: number;
  log: (entry: LogEntry) => void;
};

function describeReport(report: DeliveryReport): LogEntry {
  if (report.kind === 'skipped') {
    return { level: 'info', message: 'skipped', reason: report.claim.kind };
  }
  const { leaseNumber, response, durationMs, result } = report;
  const recorded = result.kind === 'recorded' ? result.status : 'stale';
  return {
    level: recorded === 'delivered' ? 'info' : 'warn',
    message: 'attempted',
    leaseNumber,
    response: response.kind === 'response' ? response.status : response.kind,
    durationMs,
    status: recorded,
  };
}

export function startWorker(options: WorkerOptions): QueueConsumer {
  const { queue, concurrency, infrastructureRetryMs, log, ...dependencies } = options;
  const report = ({ destinationId, eventId }: MessageRef, result: DeliveryReport) => {
    log({ ...describeReport(result), destinationId, eventId });
  };
  return queue.consume(
    async (item) => {
      try {
        return await deliver(item, { ...dependencies, queue, report });
      } catch (error) {
        const { destinationId, eventId } = item;
        const reason = error instanceof Error ? error.message : String(error);
        log({ level: 'error', message: 'failed', destinationId, eventId, reason });
        throw error;
      }
    },
    {
      concurrency,
      ...(infrastructureRetryMs === undefined ? {} : { infrastructureRetryMs }),
    },
  );
}
