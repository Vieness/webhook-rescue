import type { DeliveryResponse, HttpSender, OutgoingRequest } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';

export class FetchSender implements HttpSender {
  readonly #urlOf: (destinationId: string) => URL;
  readonly #timeoutMs: number;

  constructor(urlOf: (destinationId: string) => URL, timeoutMs: number = settings.httpTimeoutMs) {
    this.#urlOf = urlOf;
    this.#timeoutMs = timeoutMs;
  }

  async send({ destinationId, headers, body }: OutgoingRequest): Promise<DeliveryResponse> {
    const url = this.#urlOf(destinationId);
    const signal = AbortSignal.timeout(this.#timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: Buffer.from(body),
        redirect: 'manual',
        signal,
      });
      response.body?.cancel().catch(() => undefined);
      return {
        kind: 'response',
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
      };
    } catch {
      return { kind: signal.aborted ? 'timeout' : 'network_error' };
    }
  }
}
