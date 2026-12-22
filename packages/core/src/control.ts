import type { DeliveryState } from './delivery-state.ts';
import type { Destination } from './destination.ts';
import type { MessageRef, MessageStatus } from './message.ts';
import type { Queue } from './queue.ts';
import { isKnownSource } from './receive.ts';
import type { SignedHeaders, VerificationFailure } from './signature.ts';
import { deriveControlKey, verify } from './signature.ts';

export type ControlAction =
  | { action: 'stop' }
  | { action: 'resume' }
  | { action: 'check' }
  | { action: 'resend'; eventId: string };

export type AttentionItem = {
  eventId: string;
  attempts: number;
  receivedAt: number;
  lastAttemptAt: number | null;
};

export interface DestinationOverview {
  countByStatus(destinationId: string): Promise<Record<MessageStatus, number>>;
  listNeedsAttention(destinationId: string, limit: number): Promise<readonly AttentionItem[]>;
}

export type ControlRequest = {
  destinationId: string;
  headers: Partial<SignedHeaders>;
  body: Uint8Array;
};

export type ControlAuthorization =
  { ok: true } | { ok: false; reason: VerificationFailure | 'unknown_destination' };

export type ControlDependencies = {
  state: Pick<DeliveryState, 'stop' | 'resume' | 'checkSoon' | 'resend' | 'getDestination'>;
  queue: Queue;
  now: () => number;
};

export type ControlResult =
  | { kind: 'applied'; state: Destination['state'] }
  | { kind: 'resent'; queued: boolean }
  | { kind: 'nothing_to_resend' };

export function authorizeControl(
  { destinationId, headers, body }: ControlRequest,
  masterKeys: readonly Uint8Array[],
  now: number,
): ControlAuthorization {
  if (!isKnownSource(destinationId)) {
    return { ok: false, reason: 'unknown_destination' };
  }
  const keys = masterKeys.map((masterKey) => deriveControlKey(masterKey, destinationId));
  const signature = verify(keys, headers, body, now);
  return signature.ok ? { ok: true } : signature;
}

async function resend(
  ref: MessageRef,
  { state, queue }: ControlDependencies,
): Promise<ControlResult> {
  if (!(await state.resend(ref))) {
    return { kind: 'nothing_to_resend' };
  }
  try {
    await queue.send({ ...ref, kind: 'normal' }, 0);
    return { kind: 'resent', queued: true };
  } catch {
    return { kind: 'resent', queued: false };
  }
}

export async function control(
  destinationId: string,
  request: ControlAction,
  dependencies: ControlDependencies,
): Promise<ControlResult> {
  const { state, now } = dependencies;
  switch (request.action) {
    case 'resend':
      return resend({ destinationId, eventId: request.eventId }, dependencies);
    case 'stop':
      await state.stop(destinationId, now());
      break;
    case 'resume':
      await state.resume(destinationId, now());
      break;
    case 'check':
      await state.checkSoon(destinationId, now());
      break;
  }
  return { kind: 'applied', state: (await state.getDestination(destinationId)).state };
}
