import type { DeliveryState } from './delivery-state.ts';
import type { DestinationState } from './destination.ts';
import { nextRecoveryAction } from './destination.ts';
import type { Queue } from './queue.ts';
import type { WaitingList } from './waiting-list.ts';

export interface HealthChecker {
  isHealthy(destinationId: string): Promise<boolean>;
}

export type RecoveryReport =
  | { kind: 'health_checked'; healthy: boolean; failedProbeRounds: number }
  | { kind: 'portion_started'; portionId: number; size: number; state: DestinationState }
  | { kind: 'portion_expired'; state: DestinationState }
  | { kind: 'opened' };

export type RecoverDependencies = {
  state: Pick<
    DeliveryState,
    'lock' | 'unlock' | 'getDestination' | 'applyHealth' | 'startPortion' | 'closePortion'
  >;
  waiting: WaitingList;
  queue: Queue;
  health: HealthChecker;
  now: () => number;
  report: (destinationId: string, report: RecoveryReport) => void;
};

const maxSteps = 10;

async function takeStep(
  destinationId: string,
  dependencies: RecoverDependencies,
): Promise<'continue' | 'stop'> {
  const { state, waiting, queue, health, now, report } = dependencies;
  const destination = await state.getDestination(destinationId);
  const { version } = destination;
  const action = nextRecoveryAction(destination, now());
  switch (action.kind) {
    case 'none':
      return 'stop';
    case 'check_health': {
      const healthy = await health.isHealthy(destinationId);
      const change = await state.applyHealth(destinationId, version, healthy, now());
      if (change.kind === 'changed') {
        report(destinationId, {
          kind: 'health_checked',
          healthy,
          failedProbeRounds: destination.probeRound,
        });
      }
      return 'continue';
    }
    case 'close_portion': {
      const change = await state.closePortion(destinationId, version, now());
      if (change.kind === 'changed') {
        report(destinationId, { kind: 'portion_expired', state: change.destination.state });
      }
      return 'continue';
    }
    case 'look_for_late_waiting':
    case 'start_portion': {
      const mode = action.kind === 'start_portion' ? action.mode : 'drain';
      const eventIds = await waiting.pick(destinationId, action.size, mode);
      if (action.kind === 'look_for_late_waiting' && eventIds.length === 0) {
        return 'stop';
      }
      const change = await state.startPortion(destinationId, version, eventIds, now());
      if (change.kind === 'conflict') {
        return 'continue';
      }
      const { portion, state: current } = change.destination;
      if (portion === null) {
        if (destination.state !== 'open' && current === 'open') {
          report(destinationId, { kind: 'opened' });
        }
        return 'continue';
      }
      report(destinationId, {
        kind: 'portion_started',
        portionId: portion.id,
        size: portion.pending.length,
        state: current,
      });
      for (const eventId of portion.pending) {
        await queue.send({ destinationId, eventId, kind: 'portion' }, 0);
      }
      return 'stop';
    }
  }
}

export async function recover(
  destinationId: string,
  owner: string,
  dependencies: RecoverDependencies,
): Promise<void> {
  const { state, now } = dependencies;
  if (!(await state.lock(destinationId, owner, now()))) {
    return;
  }
  try {
    for (let step = 0; step < maxSteps; step += 1) {
      if ((await takeStep(destinationId, dependencies)) === 'stop') {
        break;
      }
    }
  } finally {
    await state.unlock(destinationId, owner);
  }
}
