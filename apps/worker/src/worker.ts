import { randomUUID } from 'node:crypto';
import type { BullQueue } from '@webhook-rescue/adapters-local';
import type {
  DeliverDependencies,
  DeliveryReport,
  DeliveryState,
  HealthChecker,
  MessageRef,
  OverdueMessages,
  RecoveryReport,
  WaitingList,
} from '@webhook-rescue/core';
import { deliver, recover, settings, sweep } from '@webhook-rescue/core';
import { repeat } from './repeat.ts';

export type LogEntry = { level: 'info' | 'warn' | 'error'; message: string } & Record<
  string,
  unknown
>;

export type WorkerOptions = Omit<
  DeliverDependencies,
  'state' | 'queue' | 'report' | 'recoverDestination'
> & {
  state: DeliveryState;
  waiting: WaitingList;
  overdue: OverdueMessages;
  health: HealthChecker;
  queue: BullQueue;
  concurrency: number;
  infrastructureRetryMs?: number;
  recoveryIntervalMs?: number;
  log: (entry: LogEntry) => void;
};

export type RunningWorker = { close: () => Promise<void> };

const simultaneousRecoveries = 10;

function describeDelivery(report: DeliveryReport): LogEntry {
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

function describeRecovery({ kind, ...details }: RecoveryReport): LogEntry {
  const message = kind.replaceAll('_', ' ');
  const failsBehindHealthy =
    'healthy' in details && details.healthy && details.failedProbeRounds > 0;
  const level = failsBehindHealthy || kind === 'portion_expired' ? 'warn' : 'info';
  return { level, message, ...details };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function startWorker(options: WorkerOptions): RunningWorker {
  const { concurrency, infrastructureRetryMs, recoveryIntervalMs, log, ...dependencies } = options;
  const { state, queue, now } = dependencies;

  const recoverDestination = async (destinationId: string) => {
    try {
      await recover(destinationId, randomUUID(), {
        ...dependencies,
        report: (_id, report) => {
          log({ ...describeRecovery(report), destinationId });
        },
      });
    } catch (error) {
      const reason = describeError(error);
      log({ level: 'error', message: 'recovery failed', destinationId, reason });
    }
  };

  const consumer = queue.consume(
    async (item) => {
      try {
        return await deliver(item, {
          ...dependencies,
          recoverDestination,
          report: ({ destinationId, eventId }: MessageRef, report) => {
            log({ ...describeDelivery(report), destinationId, eventId });
          },
        });
      } catch (error) {
        const { destinationId, eventId } = item;
        const reason = describeError(error);
        log({ level: 'error', message: 'failed', destinationId, eventId, reason });
        throw error;
      }
    },
    {
      concurrency,
      ...(infrastructureRetryMs === undefined ? {} : { infrastructureRetryMs }),
    },
  );

  const recovery = repeat(
    async () => {
      const remaining = [...(await state.listActive(now()))];
      const recoverNext = async () => {
        for (let id = remaining.pop(); id !== undefined; id = remaining.pop()) {
          await recoverDestination(id);
        }
      };
      await Promise.all(Array.from({ length: simultaneousRecoveries }, recoverNext));
    },
    recoveryIntervalMs ?? settings.healthIntervalMs,
    (error) => {
      log({ level: 'error', message: 'recovery check failed', reason: describeError(error) });
    },
  );

  const sweeping = repeat(
    () =>
      sweep({
        ...dependencies,
        report: ({ destinationId, eventId }, message) => {
          log({ level: 'warn', message, destinationId, eventId });
        },
      }),
    recoveryIntervalMs ?? settings.healthIntervalMs,
    (error) => {
      log({ level: 'error', message: 'sweep failed', reason: describeError(error) });
    },
  );

  return {
    close: async () => {
      await Promise.all([recovery.close(), sweeping.close(), consumer.close()]);
    },
  };
}
