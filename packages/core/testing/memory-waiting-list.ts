import type { Message, PickMode, WaitingList } from '../src/index.ts';
import type { MemoryDeliveryState } from './memory-delivery-state.ts';

function byAge(a: Message, b: Message): number {
  return a.receivedAt - b.receivedAt || (a.eventId < b.eventId ? -1 : 1);
}

export class MemoryWaitingList implements WaitingList {
  readonly #state: MemoryDeliveryState;

  constructor(state: MemoryDeliveryState) {
    this.#state = state;
  }

  pick(destinationId: string, count: number, mode: PickMode): Promise<readonly string[]> {
    const waiting = this.#state
      .messages()
      .filter((message) => message.destinationId === destinationId && message.status === 'waiting')
      .toSorted(byAge);
    if (mode === 'probe') {
      const byProbe = waiting.toSorted((a, b) => (a.lastProbedAt ?? 0) - (b.lastProbedAt ?? 0));
      return Promise.resolve(byProbe.slice(0, count).map((message) => message.eventId));
    }
    const oldest = waiting.slice(0, Math.ceil(count / 2));
    const newest = waiting.toReversed().slice(0, Math.floor(count / 2));
    return Promise.resolve([...new Set([...oldest, ...newest].map((message) => message.eventId))]);
  }
}
