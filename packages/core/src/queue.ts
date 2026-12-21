import type { MessageRef } from './message.ts';

export type QueueItem = MessageRef & { kind: 'normal' | 'retry' | 'portion' };

export type HandlingResult = { kind: 'done' } | { kind: 'return'; delayMs: number };

export type QueueHandler = (item: QueueItem) => Promise<HandlingResult>;

export interface Queue {
  send(item: QueueItem, delayMs: number): Promise<void>;
}
