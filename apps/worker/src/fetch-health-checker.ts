import type { HealthChecker } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';

const noHealthEndpoint = 404;

export class FetchHealthChecker implements HealthChecker {
  readonly #urlOf: (destinationId: string) => URL;
  readonly #timeoutMs: number;

  constructor(urlOf: (destinationId: string) => URL, timeoutMs: number = settings.healthTimeoutMs) {
    this.#urlOf = urlOf;
    this.#timeoutMs = timeoutMs;
  }

  async isHealthy(destinationId: string): Promise<boolean> {
    const url = this.#urlOf(destinationId);
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      response.body?.cancel().catch(() => undefined);
      return response.ok || response.status === noHealthEndpoint;
    } catch {
      return false;
    }
  }
}
