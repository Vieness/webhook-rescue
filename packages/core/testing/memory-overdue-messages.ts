import type { Message, MessageRef, OverdueMessages } from '../src/index.ts';
import { settings } from '../src/index.ts';
import type { MemoryDeliveryState } from './memory-delivery-state.ts';

function stuckSince(message: Message): number | null {
  switch (message.status) {
    case 'queued':
      return message.portionId === null ? message.receivedAt + settings.stuckAfterMs : null;
    case 'retrying':
      return (message.nextAttemptAt ?? 0) + settings.stuckAfterMs;
    case 'delivering':
      return (message.leaseUntil ?? 0) + settings.abandonedAfterMs;
    default:
      return null;
  }
}

export class MemoryOverdueMessages implements OverdueMessages {
  readonly #state: MemoryDeliveryState;
  readonly #requeuedAt = new Map<string, number>();

  constructor(state: MemoryDeliveryState) {
    this.#state = state;
  }

  takeStuck(now: number, limit: number): Promise<readonly MessageRef[]> {
    const key = (ref: MessageRef) => JSON.stringify([ref.destinationId, ref.eventId]);
    const stuck = this.#state.messages().filter((message) => {
      const since = stuckSince(message);
      const requeuedAt = this.#requeuedAt.get(key(message));
      return (
        since !== null &&
        since <= now &&
        (requeuedAt === undefined || requeuedAt + settings.stuckAfterMs <= now)
      );
    });
    const taken = stuck.toSorted((a, b) => a.receivedAt - b.receivedAt).slice(0, limit);
    for (const message of taken) {
      this.#requeuedAt.set(key(message), now);
    }
    return Promise.resolve(taken);
  }

  listExpired(now: number, limit: number): Promise<readonly MessageRef[]> {
    const expired = this.#state
      .messages()
      .filter(
        ({ status, firstWaitingAt }) =>
          status === 'waiting' &&
          firstWaitingAt !== null &&
          firstWaitingAt + settings.maxWaitingMs <= now,
      );
    return Promise.resolve(expired.slice(0, limit));
  }
}
