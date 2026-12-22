import type { DeliveryState } from './delivery-state.ts';
import type { MessageRef } from './message.ts';
import type { Queue } from './queue.ts';
import { settings } from './settings.ts';

export interface OverdueMessages {
  takeStuck(now: number, limit: number): Promise<readonly MessageRef[]>;
  listExpired(now: number, limit: number): Promise<readonly MessageRef[]>;
}

export type SweepReport = 'requeued' | 'expired';

export type SweepDependencies = {
  overdue: OverdueMessages;
  state: Pick<DeliveryState, 'expireWaiting'>;
  queue: Queue;
  now: () => number;
  report: (ref: MessageRef, report: SweepReport) => void;
};

export async function sweep(dependencies: SweepDependencies): Promise<void> {
  const { overdue, state, queue, now, report } = dependencies;
  for (const ref of await overdue.listExpired(now(), settings.sweepBatchSize)) {
    if (await state.expireWaiting(ref, now())) {
      report(ref, 'expired');
    }
  }
  for (const { destinationId, eventId } of await overdue.takeStuck(
    now(),
    settings.sweepBatchSize,
  )) {
    await queue.send({ destinationId, eventId, kind: 'normal' }, 0);
    report({ destinationId, eventId }, 'requeued');
  }
}
