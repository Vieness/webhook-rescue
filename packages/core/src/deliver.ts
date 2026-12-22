import type { ClaimResult, FinishResult } from './delivery.ts';
import type { DeliveryState } from './delivery-state.ts';
import type { HttpSender } from './http-sender.ts';
import type { MessageRef } from './message.ts';
import type { DeliveryResponse } from './outcome.ts';
import { classify } from './outcome.ts';
import type { PayloadStore } from './payload-store.ts';
import type { HandlingResult, Queue } from './queue.ts';
import { settings } from './settings.ts';
import { deriveDestinationKey, sign } from './signature.ts';

export type DeliveryReport =
  | { kind: 'skipped'; claim: Exclude<ClaimResult, { kind: 'claimed' }> }
  | {
      kind: 'attempted';
      leaseNumber: number;
      response: DeliveryResponse;
      durationMs: number;
      result: FinishResult;
    };

export type DeliverDependencies = {
  signingKey: Uint8Array;
  state: Pick<DeliveryState, 'claim' | 'finish'>;
  payloads: Pick<PayloadStore, 'get'>;
  queue: Queue;
  sender: HttpSender;
  now: () => number;
  random: () => number;
  recoverDestination: (destinationId: string) => Promise<void>;
  report: (ref: MessageRef, report: DeliveryReport) => void;
};

function delayUntil(at: number, now: number): number {
  return Math.min(Math.max(at - now, 0), settings.maxQueueDelayMs);
}

export async function deliver(
  { destinationId, eventId }: MessageRef,
  dependencies: DeliverDependencies,
): Promise<HandlingResult> {
  const { signingKey, state, payloads, queue, sender, now, random, report } = dependencies;
  const ref = { destinationId, eventId };
  const claim = await state.claim(ref, now());
  if (claim.kind !== 'claimed') {
    report(ref, { kind: 'skipped', claim });
    return claim.kind === 'later'
      ? { kind: 'return', delayMs: delayUntil(claim.at, now()) }
      : { kind: 'done' };
  }
  const payload = await payloads.get(ref);
  if (payload === null) {
    throw new Error(`The original of ${destinationId}/${eventId} is missing`);
  }
  const { leaseNumber } = claim;
  const startedAt = now();
  const key = deriveDestinationKey(signingKey, destinationId);
  const response = await sender.send({
    destinationId,
    headers: {
      ...sign(key, eventId, payload.body, startedAt),
      'content-type': payload.contentType,
    },
    body: payload.body,
  });
  const finishedAt = now();
  const result = await state.finish(ref, {
    leaseNumber,
    outcome: classify(response, finishedAt),
    now: finishedAt,
    random: random(),
  });
  report(ref, {
    kind: 'attempted',
    leaseNumber,
    response,
    durationMs: finishedAt - startedAt,
    result,
  });
  if (result.kind === 'recorded' && result.retryAt !== null) {
    await queue.send({ ...ref, kind: 'retry' }, delayUntil(result.retryAt, now()));
  }
  if (result.kind === 'recorded' && result.runRecovery) {
    await dependencies.recoverDestination(destinationId);
  }
  return { kind: 'done' };
}
