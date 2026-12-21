import { settings } from './settings.ts';

export type MessageRef = { destinationId: string; eventId: string };

export type MessageStatus =
  'queued' | 'delivering' | 'retrying' | 'waiting' | 'delivered' | 'needs_attention';

export type Message = MessageRef & {
  status: MessageStatus;
  attempts: number;
  leaseNumber: number;
  leaseUntil: number | null;
  lastAttemptAt: number | null;
  previousAttemptAt: number | null;
  nextAttemptAt: number | null;
  portionId: number | null;
  firstWaitingAt: number | null;
  lastProbedAt: number | null;
  receivedAt: number;
  deliveredAt: number | null;
};

export function newMessage(ref: MessageRef, now: number): Message {
  return {
    destinationId: ref.destinationId,
    eventId: ref.eventId,
    status: 'queued',
    attempts: 0,
    leaseNumber: 0,
    leaseUntil: null,
    lastAttemptAt: null,
    previousAttemptAt: null,
    nextAttemptAt: null,
    portionId: null,
    firstWaitingAt: null,
    lastProbedAt: null,
    receivedAt: now,
    deliveredAt: null,
  };
}

export function toWaiting(message: Message, now: number): Message {
  return {
    ...message,
    status: 'waiting',
    attempts: 0,
    leaseUntil: null,
    nextAttemptAt: null,
    portionId: null,
    firstWaitingAt: message.firstWaitingAt ?? now,
  };
}

export function releaseToWaiting(message: Message, now: number): Message {
  return message.status === 'queued' || message.status === 'needs_attention'
    ? toWaiting(message, now)
    : message;
}

export function toNeedsAttention(message: Message): Message {
  return {
    ...message,
    status: 'needs_attention',
    leaseUntil: null,
    nextAttemptAt: null,
    portionId: null,
  };
}

export function expireWaiting(message: Message, now: number): Message {
  const expired =
    message.status === 'waiting' &&
    message.firstWaitingAt !== null &&
    now - message.firstWaitingAt >= settings.maxWaitingMs;
  return expired ? toNeedsAttention(message) : message;
}

export function resend(message: Message): Message {
  return message.status === 'needs_attention'
    ? { ...message, status: 'queued', attempts: 0, firstWaitingAt: null }
    : message;
}

export function joinPortion(message: Message, portionId: number): Message {
  return message.status === 'waiting' ? { ...message, status: 'queued', portionId } : message;
}
