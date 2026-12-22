import type {
  ClaimResult,
  DeliveryState,
  Destination,
  FinishInput,
  FinishResult,
  Message,
  MessageRef,
  VersionedChange,
} from '../src/index.ts';
import {
  applyHealth,
  checkSoon,
  closePortion,
  decideClaim,
  decideFinish,
  expireWaiting,
  joinPortion,
  newDestination,
  newMessage,
  nextRecoveryAction,
  releaseToWaiting,
  resend,
  resume,
  settings,
  startPortion,
  stop,
} from '../src/index.ts';

export class MemoryDeliveryState implements DeliveryState {
  readonly #messages = new Map<string, Message>();
  readonly #destinations = new Map<string, Destination>();
  readonly #locks = new Map<string, { owner: string; until: number }>();

  claim(ref: MessageRef, now: number): Promise<ClaimResult> {
    const message = this.#message(ref) ?? newMessage(ref, now);
    const decision = decideClaim(message, this.#destination(ref.destinationId), now);
    this.#save(decision.message);
    return Promise.resolve(decision.result);
  }

  finish(ref: MessageRef, input: FinishInput): Promise<FinishResult> {
    const message = this.#message(ref);
    if (!message) {
      return Promise.resolve({ kind: 'stale' });
    }
    const decision = decideFinish(message, this.#destination(ref.destinationId), input);
    if (decision.result.kind === 'recorded') {
      this.#save(decision.message);
      this.#destinations.set(ref.destinationId, decision.destination);
      this.#release(ref.destinationId, decision.release, input.now);
    }
    return Promise.resolve(decision.result);
  }

  getMessage(ref: MessageRef): Promise<Message | null> {
    return Promise.resolve(this.#message(ref) ?? null);
  }

  getDestination(destinationId: string): Promise<Destination> {
    return Promise.resolve(this.#destination(destinationId));
  }

  listActive(now: number): Promise<readonly string[]> {
    const active = [...this.#destinations.values()].filter(
      (destination) =>
        destination.state !== 'stopped' &&
        (destination.state !== 'open' || nextRecoveryAction(destination, now).kind !== 'none'),
    );
    return Promise.resolve(active.map((destination) => destination.destinationId));
  }

  lock(destinationId: string, owner: string, now: number): Promise<boolean> {
    const current = this.#locks.get(destinationId);
    if (current && current.owner !== owner && current.until > now) {
      return Promise.resolve(false);
    }
    this.#locks.set(destinationId, { owner, until: now + settings.recoveryLockMs });
    return Promise.resolve(true);
  }

  unlock(destinationId: string, owner: string): Promise<void> {
    if (this.#locks.get(destinationId)?.owner === owner) {
      this.#locks.delete(destinationId);
    }
    return Promise.resolve();
  }

  applyHealth(id: string, version: number, healthy: boolean, now: number) {
    return this.#change(id, version, (destination) => applyHealth(destination, healthy, now));
  }

  startPortion(id: string, version: number, eventIds: readonly string[], now: number) {
    const waiting = eventIds.filter(
      (eventId) => this.#message({ destinationId: id, eventId })?.status === 'waiting',
    );
    return this.#change(id, version, (destination) => {
      const next = startPortion(destination, waiting, now);
      if (next.portion !== null && next.portion.id !== destination.portion?.id) {
        for (const eventId of waiting) {
          const message = this.#message({ destinationId: id, eventId });
          if (message) {
            this.#save(joinPortion(message, next.portion.id));
          }
        }
      }
      return next;
    });
  }

  closePortion(id: string, version: number, now: number) {
    return this.#change(id, version, (destination) => {
      this.#release(id, destination.portion?.pending ?? [], now);
      return closePortion(destination, now);
    });
  }

  expireWaiting(ref: MessageRef, now: number): Promise<boolean> {
    return this.#update(ref, (message) => expireWaiting(message, now));
  }

  resend(ref: MessageRef): Promise<boolean> {
    return this.#update(ref, resend);
  }

  stop(id: string, now: number): Promise<void> {
    const destination = this.#destination(id);
    this.#release(id, destination.portion?.pending ?? [], now);
    this.#destinations.set(id, stop(destination, 'manual'));
    return Promise.resolve();
  }

  resume(id: string, now: number): Promise<void> {
    this.#destinations.set(id, resume(this.#destination(id), now));
    return Promise.resolve();
  }

  checkSoon(id: string, now: number): Promise<void> {
    this.#destinations.set(id, checkSoon(this.#destination(id), now));
    return Promise.resolve();
  }

  store(ref: MessageRef, now: number): void {
    if (!this.#message(ref)) {
      this.#save(newMessage(ref, now));
    }
  }

  messages(): readonly Message[] {
    return [...this.#messages.values()];
  }

  #message(ref: MessageRef): Message | undefined {
    return this.#messages.get(JSON.stringify([ref.destinationId, ref.eventId]));
  }

  #save(message: Message): void {
    this.#messages.set(JSON.stringify([message.destinationId, message.eventId]), message);
  }

  #destination(id: string): Destination {
    return this.#destinations.get(id) ?? newDestination(id);
  }

  #release(destinationId: string, eventIds: readonly string[], now: number): void {
    for (const eventId of eventIds) {
      const message = this.#message({ destinationId, eventId });
      if (message) {
        this.#save(releaseToWaiting(message, now));
      }
    }
  }

  #update(ref: MessageRef, update: (message: Message) => Message): Promise<boolean> {
    const message = this.#message(ref);
    if (!message) {
      return Promise.resolve(false);
    }
    const next = update(message);
    this.#save(next);
    return Promise.resolve(next !== message);
  }

  #change(
    id: string,
    version: number,
    update: (destination: Destination) => Destination,
  ): Promise<VersionedChange> {
    const current = this.#destination(id);
    if (current.version !== version) {
      return Promise.resolve({ kind: 'conflict' });
    }
    const destination = update(current);
    this.#destinations.set(id, destination);
    return Promise.resolve({ kind: 'changed', destination });
  }
}
