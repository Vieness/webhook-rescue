import type { MessageRef } from './message.ts';

export type Payload = { body: Uint8Array; contentType: string };

export interface PayloadStore {
  putIfAbsent(ref: MessageRef, payload: Payload, now: number): Promise<'stored' | 'exists'>;
  get(ref: MessageRef): Promise<Payload | null>;
}
