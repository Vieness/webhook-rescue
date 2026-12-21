import { probeDelay } from './backoff.ts';
import { settings } from './settings.ts';

export type DestinationState = 'open' | 'paused' | 'probing' | 'draining' | 'stopped';

export type PauseReason = 'failures' | 'exhausted' | 'bad_data_streak' | 'portion_failed';

export type StopReason = 'gone' | 'manual';

export type Portion = {
  id: number;
  pending: readonly string[];
  succeeded: number;
  failed: number;
  retryAfterMs: number | null;
  deadline: number;
};

export type Destination = {
  destinationId: string;
  version: number;
  state: DestinationState;
  reason: PauseReason | StopReason | null;
  failureStreak: readonly string[];
  badDataStreak: readonly string[];
  lastSuccessAt: number | null;
  nextCheckAt: number | null;
  probeRound: number;
  probesLeft: number;
  sizeStep: number;
  portion: Portion | null;
  lastPortionId: number;
  openedAt: number | null;
};

export type RecoveryAction =
  | { kind: 'none' }
  | { kind: 'check_health' }
  | { kind: 'start_portion'; size: number; mode: 'probe' | 'drain' }
  | { kind: 'close_portion' }
  | { kind: 'look_for_late_waiting'; size: number };

export function newDestination(destinationId: string): Destination {
  return {
    destinationId,
    version: 0,
    state: 'open',
    reason: null,
    failureStreak: [],
    badDataStreak: [],
    lastSuccessAt: null,
    nextCheckAt: null,
    probeRound: 0,
    probesLeft: 0,
    sizeStep: 0,
    portion: null,
    lastPortionId: 0,
    openedAt: null,
  };
}

function change(destination: Destination, changes: Partial<Destination>): Destination {
  return { ...destination, ...changes, version: destination.version + 1 };
}

function portionSize(step: number): number {
  return settings.portionSizes[Math.min(step, settings.portionSizes.length - 1)] ?? 1;
}

export function addToStreak(streak: readonly string[], eventId: string): readonly string[] {
  return streak.includes(eventId) ? streak : [...streak, eventId];
}

export function pause(destination: Destination, reason: PauseReason, now: number): Destination {
  return change(destination, {
    state: 'paused',
    reason,
    failureStreak: [],
    badDataStreak: [],
    nextCheckAt: now + settings.healthIntervalMs,
    probeRound: 0,
    probesLeft: 0,
    portion: null,
    openedAt: null,
  });
}

export function stop(destination: Destination, reason: StopReason): Destination {
  return change(destination, {
    state: 'stopped',
    reason,
    failureStreak: [],
    badDataStreak: [],
    nextCheckAt: null,
    portion: null,
    openedAt: null,
  });
}

export function resume(destination: Destination, now: number): Destination {
  return destination.state === 'stopped'
    ? change(destination, { state: 'paused', reason: 'failures', nextCheckAt: now, probeRound: 0 })
    : destination;
}

export function checkSoon(destination: Destination, now: number): Destination {
  return destination.state === 'paused' ? change(destination, { nextCheckAt: now }) : destination;
}

export function applyHealth(destination: Destination, healthy: boolean, now: number): Destination {
  if (destination.state !== 'paused') {
    return destination;
  }
  return healthy
    ? change(destination, {
        state: 'probing',
        probesLeft: settings.probesPerRound,
        nextCheckAt: null,
        portion: null,
      })
    : change(destination, { nextCheckAt: now + settings.healthIntervalMs });
}

function open(destination: Destination, now: number): Destination {
  return change(destination, {
    state: 'open',
    reason: null,
    failureStreak: [],
    badDataStreak: [],
    nextCheckAt: null,
    probeRound: 0,
    probesLeft: 0,
    sizeStep: 0,
    portion: null,
    openedAt: now,
  });
}

export function startPortion(
  destination: Destination,
  eventIds: readonly string[],
  now: number,
): Destination {
  if (destination.portion !== null) {
    return destination;
  }
  const isReleasing = destination.state === 'probing' || destination.state === 'draining';
  if (eventIds.length === 0) {
    return isReleasing ? open(destination, now) : destination;
  }
  if (!isReleasing && destination.state !== 'open') {
    return destination;
  }
  const id = destination.lastPortionId + 1;
  return change(destination, {
    ...(destination.state === 'open' ? { state: 'draining', sizeStep: 1, openedAt: null } : {}),
    lastPortionId: id,
    portion: {
      id,
      pending: eventIds,
      succeeded: 0,
      failed: 0,
      retryAfterMs: null,
      deadline: now + settings.portionDeadlineMs,
    },
  });
}

export type PortionResult = 'succeeded' | 'failed' | 'neutral';

export function recordInPortion(
  destination: Destination,
  eventId: string,
  result: PortionResult,
  retryAfterMs: number | null,
  now: number,
): Destination {
  const { portion } = destination;
  if (!portion?.pending.includes(eventId)) {
    return destination;
  }
  const updated: Portion = {
    ...portion,
    pending: portion.pending.filter((pending) => pending !== eventId),
    succeeded: portion.succeeded + (result === 'succeeded' ? 1 : 0),
    failed: portion.failed + (result === 'failed' ? 1 : 0),
    retryAfterMs:
      retryAfterMs === null
        ? portion.retryAfterMs
        : Math.max(retryAfterMs, portion.retryAfterMs ?? 0),
  };
  return updated.pending.length > 0
    ? change(destination, { portion: updated })
    : settle(destination, updated, now);
}

export function closePortion(destination: Destination, now: number): Destination {
  return destination.portion === null ? destination : settle(destination, destination.portion, now);
}

function settle(destination: Destination, portion: Portion, now: number): Destination {
  return destination.state === 'probing'
    ? settleProbe(destination, portion, now)
    : settleDrain(destination, portion, now);
}

function settleProbe(destination: Destination, portion: Portion, now: number): Destination {
  if (portion.succeeded > 0) {
    return change(destination, {
      state: 'draining',
      reason: null,
      sizeStep: 1,
      probeRound: 0,
      probesLeft: 0,
      portion: null,
    });
  }
  if (portion.failed === 0) {
    return change(destination, { portion: null });
  }
  if (destination.probesLeft > 1) {
    return change(destination, { portion: null, probesLeft: destination.probesLeft - 1 });
  }
  return change(destination, {
    state: 'paused',
    portion: null,
    probesLeft: 0,
    nextCheckAt: now + probeDelay(destination.probeRound, portion.retryAfterMs),
    probeRound: destination.probeRound + 1,
  });
}

function settleDrain(destination: Destination, portion: Portion, now: number): Destination {
  if (portion.failed > 0 && portion.succeeded === 0) {
    return pause(destination, 'portion_failed', now);
  }
  const lastStep = settings.portionSizes.length - 1;
  const movement = portion.failed > 0 ? -1 : portion.succeeded > 0 ? 1 : 0;
  return change(destination, {
    portion: null,
    sizeStep: Math.min(Math.max(destination.sizeStep + movement, 0), lastStep),
  });
}

export function nextRecoveryAction(destination: Destination, now: number): RecoveryAction {
  const { state, portion, nextCheckAt, openedAt, sizeStep } = destination;
  switch (state) {
    case 'stopped':
      return { kind: 'none' };
    case 'open':
      return openedAt !== null && now - openedAt <= settings.lateWaitingCheckMs
        ? { kind: 'look_for_late_waiting', size: portionSize(1) }
        : { kind: 'none' };
    case 'paused':
      return nextCheckAt !== null && now >= nextCheckAt
        ? { kind: 'check_health' }
        : { kind: 'none' };
    case 'probing':
    case 'draining':
      if (portion !== null) {
        return now >= portion.deadline ? { kind: 'close_portion' } : { kind: 'none' };
      }
      return state === 'probing'
        ? { kind: 'start_portion', size: portionSize(0), mode: 'probe' }
        : { kind: 'start_portion', size: portionSize(sizeStep), mode: 'drain' };
  }
}
