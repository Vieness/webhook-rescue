import type { DeliveryResponse } from './outcome.ts';
import type { SignedHeaders } from './signature.ts';

export type OutgoingRequest = {
  destinationId: string;
  headers: SignedHeaders & { 'content-type': string };
  body: Uint8Array;
};

export interface HttpSender {
  send(request: OutgoingRequest): Promise<DeliveryResponse>;
}
