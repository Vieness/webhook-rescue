import { describe, expect, it } from 'vitest';
import type { Destination } from '../src/index.ts';
import {
  applyHealth,
  newDestination,
  nextRecoveryAction,
  pause,
  recordInPortion,
  settings,
  startPortion,
} from '../src/index.ts';

const start = 1_800_000_000_000;

const probing = applyHealth(
  pause(newDestination('demo_a'), 'failures', start),
  true,
  start + settings.healthIntervalMs,
);

const finishPortion = (destination: Destination, succeeded: number, failed: number) => {
  const ids = Array.from({ length: succeeded + failed }, (_, index) => `evt_${String(index)}`);
  return ids.reduce(
    (current, id, index) =>
      recordInPortion(current, id, index < succeeded ? 'succeeded' : 'failed', null, start),
    startPortion(destination, ids, start),
  );
};

const nextSize = (destination: Destination) => {
  const action = nextRecoveryAction(destination, start);
  return action.kind === 'start_portion' ? action.size : null;
};

describe('destination', () => {
  it('waits a minute before asking for health', () => {
    const paused = pause(newDestination('demo_a'), 'failures', start);
    expect(nextRecoveryAction(paused, start + settings.healthIntervalMs - 1).kind).toBe('none');
    expect(nextRecoveryAction(paused, start + settings.healthIntervalMs).kind).toBe('check_health');
  });

  it('grows portions after success and shrinks them after partial failure', () => {
    const afterProbe = finishPortion(probing, 1, 0);
    expect(nextSize(probing)).toBe(1);
    expect(nextSize(afterProbe)).toBe(5);
    const afterFive = finishPortion(afterProbe, 5, 0);
    expect(nextSize(afterFive)).toBe(20);
    expect(nextSize(finishPortion(afterFive, 20, 0))).toBe(20);
    expect(nextSize(finishPortion(afterFive, 19, 1))).toBe(5);
  });

  it('keeps looking for late waiting messages for five minutes after recovery', () => {
    const opened = startPortion(probing, [], start);
    const lastMoment = start + settings.lateWaitingCheckMs;
    expect(opened.state).toBe('open');
    expect(nextRecoveryAction(opened, lastMoment).kind).toBe('look_for_late_waiting');
    expect(nextRecoveryAction(opened, lastMoment + 1).kind).toBe('none');
    expect(startPortion(opened, ['late'], start)).toMatchObject({
      state: 'draining',
      portion: { pending: ['late'] },
    });
  });

  it('closes a portion only after its deadline', () => {
    const running = startPortion(probing, ['one'], start);
    const deadline = start + settings.portionDeadlineMs;
    expect(nextRecoveryAction(running, deadline - 1).kind).toBe('none');
    expect(nextRecoveryAction(running, deadline).kind).toBe('close_portion');
  });
});
