import { maxAttempts, retryDelay } from './backoff.ts';
import type { Destination } from './destination.ts';
import { addToStreak, pause, recordInPortion, stop } from './destination.ts';
import type { Message, MessageStatus } from './message.ts';
import { toNeedsAttention, toWaiting } from './message.ts';
import type { DeliveryOutcome } from './outcome.ts';
import { settings } from './settings.ts';

export type ClaimResult =
  | { kind: 'claimed'; leaseNumber: number }
  | { kind: 'finished'; status: 'delivered' | 'needs_attention' }
  | { kind: 'later'; at: number }
  | { kind: 'parked' };

export type ClaimDecision = { message: Message; result: ClaimResult };

export type FinishResult =
  | { kind: 'stale' }
  | {
      kind: 'recorded';
      status: MessageStatus;
      retryAt: number | null;
      runRecovery: boolean;
    };

export type FinishDecision = {
  message: Message;
  destination: Destination;
  release: readonly string[];
  result: FinishResult;
};

export type FinishInput = {
  leaseNumber: number;
  outcome: DeliveryOutcome;
  now: number;
  random: number;
};

function isInCurrentPortion(message: Message, destination: Destination): boolean {
  return destination.portion !== null && destination.portion.id === message.portionId;
}

function mayDeliver(message: Message, destination: Destination): boolean {
  if (destination.state === 'open' || isInCurrentPortion(message, destination)) {
    return true;
  }
  return destination.state === 'draining' && message.attempts > 0;
}

export function decideClaim(
  message: Message,
  destination: Destination,
  now: number,
): ClaimDecision {
  const { status, leaseUntil, nextAttemptAt } = message;
  if (status === 'delivered' || status === 'needs_attention') {
    return { message, result: { kind: 'finished', status } };
  }
  if (status === 'waiting') {
    return { message, result: { kind: 'parked' } };
  }
  if (status === 'delivering' && leaseUntil !== null && leaseUntil > now) {
    return { message, result: { kind: 'later', at: leaseUntil } };
  }
  if (!mayDeliver(message, destination)) {
    return { message: toWaiting(message, now), result: { kind: 'parked' } };
  }
  if (status === 'retrying' && nextAttemptAt !== null && nextAttemptAt > now) {
    return { message, result: { kind: 'later', at: nextAttemptAt } };
  }
  const leaseNumber = message.leaseNumber + 1;
  return {
    message: {
      ...message,
      status: 'delivering',
      leaseNumber,
      leaseUntil: now + settings.leaseDurationMs,
      previousAttemptAt: message.lastAttemptAt,
      lastAttemptAt: now,
      nextAttemptAt: null,
    },
    result: { kind: 'claimed', leaseNumber },
  };
}

type Step = {
  message: Message;
  destination: Destination;
  release: readonly string[];
};

function closeInto(
  before: Destination,
  destination: Destination,
  message: Message,
  release: readonly string[] = [],
): Step {
  const unfinished = before.portion?.pending ?? [];
  return {
    message,
    destination,
    release: [...new Set([...unfinished, ...release])].filter((id) => id !== message.eventId),
  };
}

function onSuccess(message: Message, destination: Destination, now: number): Step {
  const successful: Destination = {
    ...destination,
    version: destination.version + 1,
    failureStreak: [],
    badDataStreak: [],
    lastSuccessAt: now,
  };
  return {
    message: {
      ...message,
      status: 'delivered',
      leaseUntil: null,
      portionId: null,
      deliveredAt: now,
    },
    destination: recordInPortion(successful, message.eventId, 'succeeded', null, now),
    release: [],
  };
}

function onBadData(message: Message, destination: Destination, now: number): Step {
  const { state, reason } = destination;
  if (reason === 'bad_data_streak' && (state === 'probing' || state === 'paused')) {
    return {
      message: { ...toWaiting(message, now), lastProbedAt: now },
      destination: recordInPortion(destination, message.eventId, 'failed', null, now),
      release: [],
    };
  }
  const streak = addToStreak(destination.badDataStreak, message.eventId);
  if (streak.length >= settings.failureStreak && state !== 'paused' && state !== 'stopped') {
    return closeInto(
      destination,
      pause(destination, 'bad_data_streak', now),
      toWaiting(message, now),
      streak,
    );
  }
  const counted: Destination = {
    ...destination,
    version: destination.version + 1,
    badDataStreak: streak,
  };
  return {
    message: toNeedsAttention(message),
    destination: recordInPortion(counted, message.eventId, 'neutral', null, now),
    release: [],
  };
}

function onRetry(
  message: Message,
  destination: Destination,
  outcome: Extract<DeliveryOutcome, { kind: 'retry' }>,
  now: number,
  random: number,
): Step {
  const { state } = destination;
  if (state !== 'open' && state !== 'draining') {
    return {
      message: { ...toWaiting(message, now), lastProbedAt: now },
      destination: recordInPortion(
        destination,
        message.eventId,
        'failed',
        outcome.retryAfterMs,
        now,
      ),
      release: [],
    };
  }
  const attempts = message.attempts + 1;
  if (attempts >= maxAttempts) {
    const othersSucceed =
      destination.lastSuccessAt !== null &&
      destination.lastSuccessAt > (message.previousAttemptAt ?? 0);
    return othersSucceed
      ? {
          message: toNeedsAttention({ ...message, attempts }),
          destination: recordInPortion(destination, message.eventId, 'failed', null, now),
          release: [],
        }
      : closeInto(destination, pause(destination, 'exhausted', now), toWaiting(message, now));
  }
  const retrying: Message = {
    ...message,
    status: 'retrying',
    attempts,
    leaseUntil: null,
    portionId: null,
    nextAttemptAt: now + retryDelay(attempts, outcome.retryAfterMs, random),
  };
  if (state === 'draining') {
    const recorded = recordInPortion(
      destination,
      message.eventId,
      'failed',
      outcome.retryAfterMs,
      now,
    );
    return { message: retrying, destination: recorded, release: [] };
  }
  if (outcome.overloaded) {
    return { message: retrying, destination, release: [] };
  }
  const streak = addToStreak(destination.failureStreak, message.eventId);
  return {
    message: retrying,
    destination:
      streak.length >= settings.failureStreak
        ? pause(destination, 'failures', now)
        : { ...destination, version: destination.version + 1, failureStreak: streak },
    release: [],
  };
}

function decideStep(message: Message, destination: Destination, input: FinishInput): Step {
  const { outcome, now, random } = input;
  switch (outcome.kind) {
    case 'success':
      return onSuccess(message, destination, now);
    case 'bad_data':
      return onBadData(message, destination, now);
    case 'gone':
      return closeInto(destination, stop(destination, 'gone'), toWaiting(message, now));
    case 'retry':
      return onRetry(message, destination, outcome, now, random);
  }
}

export function decideFinish(
  message: Message,
  destination: Destination,
  input: FinishInput,
): FinishDecision {
  if (message.status !== 'delivering' || message.leaseNumber !== input.leaseNumber) {
    return { message, destination, release: [], result: { kind: 'stale' } };
  }
  const step = decideStep(message, destination, input);
  const portionEnded = destination.portion !== null && step.destination.portion === null;
  const isReleasing = step.destination.state === 'probing' || step.destination.state === 'draining';
  return {
    ...step,
    result: {
      kind: 'recorded',
      status: step.message.status,
      retryAt: step.message.nextAttemptAt,
      runRecovery: portionEnded && isReleasing,
    },
  };
}
