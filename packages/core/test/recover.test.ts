import { beforeEach, describe, expect, it } from 'vitest';
import type { QueueItem, RecoverDependencies, RecoveryReport } from '../src/index.ts';
import { recover, settings } from '../src/index.ts';
import { MemoryDeliveryState, MemoryWaitingList } from '../testing/index.ts';

const start = 1_800_000_000_000;
const id = 'demo_a';

describe('recover', () => {
  let now: number;
  let healthy: boolean;
  let healthChecks: number;
  let sent: QueueItem[];
  let reports: RecoveryReport[];
  let state: MemoryDeliveryState;
  let dependencies: RecoverDependencies;

  beforeEach(() => {
    now = start;
    healthy = true;
    healthChecks = 0;
    sent = [];
    reports = [];
    state = new MemoryDeliveryState();
    dependencies = {
      state,
      waiting: new MemoryWaitingList(state),
      queue: {
        send: (item) => {
          sent.push(item);
          return Promise.resolve();
        },
      },
      health: {
        isHealthy: () => {
          healthChecks += 1;
          return Promise.resolve(healthy);
        },
      },
      now: () => now,
      report: (_id, report) => {
        reports.push(report);
      },
    };
  });

  const pauseWith = async (count: number) => {
    await state.stop(id, now);
    for (let index = 1; index <= count; index += 1) {
      now += 1;
      await state.claim({ destinationId: id, eventId: `evt_${String(index)}` }, now);
    }
    await state.resume(id, now);
  };

  const deliverSent = async () => {
    const item = sent.at(-1);
    if (item === undefined) {
      throw new Error('Nothing was sent');
    }
    const claim = await state.claim(item, now);
    if (claim.kind !== 'claimed') {
      throw new Error(`Not claimed: ${claim.kind}`);
    }
    const { leaseNumber } = claim;
    await state.finish(item, { leaseNumber, outcome: { kind: 'success' }, now, random: 0 });
  };

  it('does nothing while delivery works', async () => {
    await recover(id, 'a', dependencies);
    expect(healthChecks).toBe(0);
    expect(sent).toEqual([]);
  });

  it('releases exactly one message as a probe when the shop is healthy', async () => {
    await pauseWith(8);
    await recover(id, 'a', dependencies);
    expect(sent).toEqual([{ destinationId: id, eventId: 'evt_1', kind: 'portion' }]);
    expect(reports).toEqual([
      { kind: 'health_checked', healthy: true, failedProbeRounds: 0 },
      { kind: 'portion_started', portionId: 1, size: 1, state: 'probing' },
    ]);
    await recover(id, 'a', dependencies);
    expect(sent).toHaveLength(1);
  });

  it('releases five messages after a successful probe', async () => {
    await pauseWith(8);
    await recover(id, 'a', dependencies);
    await deliverSent();
    await recover(id, 'a', dependencies);
    expect(sent).toHaveLength(6);
    expect((await state.getDestination(id)).state).toBe('draining');
  });

  it('opens delivery when nothing waits any more', async () => {
    await pauseWith(1);
    await recover(id, 'a', dependencies);
    await deliverSent();
    await recover(id, 'a', dependencies);
    expect((await state.getDestination(id)).state).toBe('open');
    expect(reports.at(-1)).toEqual({ kind: 'opened' });
  });

  it('looks for late messages once and stops', async () => {
    await pauseWith(1);
    await recover(id, 'a', dependencies);
    await deliverSent();
    await recover(id, 'a', dependencies);
    let picks = 0;
    dependencies.waiting = {
      pick: () => {
        picks += 1;
        return Promise.resolve([]);
      },
    };
    await recover(id, 'a', dependencies);
    expect(picks).toBe(1);
  });

  it('asks an unhealthy shop once and waits', async () => {
    healthy = false;
    await pauseWith(3);
    await recover(id, 'a', dependencies);
    await recover(id, 'a', dependencies);
    expect(healthChecks).toBe(1);
    expect(sent).toEqual([]);
    now += settings.healthIntervalMs;
    await recover(id, 'a', dependencies);
    expect(healthChecks).toBe(2);
  });

  it('lets only one of two simultaneous recoveries work', async () => {
    await pauseWith(3);
    await Promise.all([recover(id, 'a', dependencies), recover(id, 'b', dependencies)]);
    expect(healthChecks).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('ignores its result when delivery was stopped during the health check', async () => {
    await pauseWith(3);
    dependencies.health.isHealthy = async () => {
      await state.stop(id, now);
      return true;
    };
    await recover(id, 'a', dependencies);
    expect((await state.getDestination(id)).state).toBe('stopped');
    expect(sent).toEqual([]);
  });

  it('frees the lock after a failure and returns the portion after its deadline', async () => {
    await pauseWith(3);
    const { queue } = dependencies;
    dependencies.queue = { send: () => Promise.reject(new Error('queue is down')) };
    await expect(recover(id, 'a', dependencies)).rejects.toThrow('queue is down');
    expect(await state.lock(id, 'b', now)).toBe(true);
    await state.unlock(id, 'b');
    dependencies.queue = queue;
    await recover(id, 'a', dependencies);
    expect(sent).toEqual([]);
    now += settings.portionDeadlineMs;
    await recover(id, 'a', dependencies);
    expect(reports).toContainEqual({ kind: 'portion_expired', state: 'probing' });
    expect(sent).toHaveLength(1);
  });
});
