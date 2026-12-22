import type { PayloadStore } from './payload-store.ts';
import type { Queue } from './queue.ts';
import { settings } from './settings.ts';
import type { SignedHeaders, VerificationFailure } from './signature.ts';
import { deriveDestinationKey, verify } from './signature.ts';

export type IncomingWebhook = {
  source: string;
  headers: Partial<SignedHeaders>;
  contentType: string;
  body: Uint8Array;
};

export type ReceiveResult =
  | { kind: 'accepted'; eventId: string; duplicate: boolean; queued: boolean }
  | { kind: 'unknown_source' }
  | { kind: 'too_large' }
  | { kind: 'refused'; reason: VerificationFailure };

export type ReceiveDependencies = {
  masterKeys: readonly Uint8Array[];
  payloads: PayloadStore;
  queue: Queue;
  whenQueueFails: 'accept' | 'throw';
  now: () => number;
};

const demoSourcePattern = /^demo_[A-Za-z0-9_-]{1,100}$/;

export function isKnownSource(source: string): boolean {
  return demoSourcePattern.test(source);
}

export async function receiveWebhook(
  webhook: IncomingWebhook,
  dependencies: ReceiveDependencies,
): Promise<ReceiveResult> {
  const { source, headers, contentType, body } = webhook;
  const { masterKeys, payloads, queue, whenQueueFails } = dependencies;
  if (!isKnownSource(source)) {
    return { kind: 'unknown_source' };
  }
  if (body.length > settings.maxBodyBytes) {
    return { kind: 'too_large' };
  }
  const now = dependencies.now();
  const keys = masterKeys.map((masterKey) => deriveDestinationKey(masterKey, source));
  const signature = verify(keys, headers, body, now);
  if (!signature.ok) {
    return { kind: 'refused', reason: signature.reason };
  }
  const ref = { destinationId: source, eventId: signature.id };
  const stored = await payloads.putIfAbsent(ref, { body, contentType }, now);
  const accepted = {
    kind: 'accepted',
    eventId: signature.id,
    duplicate: stored === 'exists',
  } as const;
  try {
    await queue.send({ ...ref, kind: 'normal' }, 0);
    return { ...accepted, queued: true };
  } catch (error) {
    if (whenQueueFails === 'throw') {
      throw error;
    }
    return { ...accepted, queued: false };
  }
}
