import type { ClaimResult, FinishInput, FinishResult } from './delivery.ts';
import type { Destination } from './destination.ts';
import type { Message, MessageRef } from './message.ts';

export type VersionedChange = { kind: 'changed'; destination: Destination } | { kind: 'conflict' };

export interface DeliveryState {
  claim(ref: MessageRef, now: number): Promise<ClaimResult>;
  finish(ref: MessageRef, input: FinishInput): Promise<FinishResult>;
  getMessage(ref: MessageRef): Promise<Message | null>;
  getDestination(destinationId: string): Promise<Destination>;
  listActive(now: number): Promise<readonly string[]>;
  lock(destinationId: string, owner: string, now: number): Promise<boolean>;
  unlock(destinationId: string, owner: string): Promise<void>;
  applyHealth(
    destinationId: string,
    version: number,
    healthy: boolean,
    now: number,
  ): Promise<VersionedChange>;
  startPortion(
    destinationId: string,
    version: number,
    eventIds: readonly string[],
    now: number,
  ): Promise<VersionedChange>;
  closePortion(destinationId: string, version: number, now: number): Promise<VersionedChange>;
  expireWaiting(ref: MessageRef, now: number): Promise<boolean>;
  resend(ref: MessageRef): Promise<boolean>;
  stop(destinationId: string, now: number): Promise<void>;
  resume(destinationId: string, now: number): Promise<void>;
  checkSoon(destinationId: string, now: number): Promise<void>;
}
