import type { DeliveryResponse, Message, MessageRef } from '../../src/index.ts';
import { classify, nextRecoveryAction, settings } from '../../src/index.ts';
import { MemoryDeliveryState } from '../../testing/index.ts';

export type ShopMode = 'ok' | 'down' | 'broken' | 'missing' | 'rejecting' | 'losing' | 'busy';

export type OrderKind = 'good' | 'invalid' | 'poison';

export type HandlerFault =
  'none' | 'duplicate' | 'crash_before_send' | 'crash_after_send' | 'crash_after_finish' | 'hang';

type ScheduledEvent = { at: number; order: number; run: () => Promise<void> };

const statusByMode: Record<ShopMode, number> = {
  ok: 200,
  down: 500,
  broken: 500,
  missing: 404,
  rejecting: 422,
  losing: 200,
  busy: 429,
};

export class World {
  now = 1_800_000_000_000;
  mode: ShopMode = 'ok';
  readonly orders = new Map<string, MessageRef & { kind: OrderKind }>();
  readonly processed = new Set<string>();
  readonly violations: string[] = [];
  readonly state = new MemoryDeliveryState();
  readonly #delivered = new Set<string>();
  readonly #events: ScheduledEvent[] = [];
  readonly #handlerFaults: HandlerFault[];
  readonly #recoveryCrashes: boolean[];
  #order = 0;

  constructor(handlerFaults: readonly HandlerFault[], recoveryCrashes: readonly boolean[]) {
    this.#handlerFaults = [...handlerFaults];
    this.#recoveryCrashes = [...recoveryCrashes];
    this.#schedule(this.now, () => this.#tick());
  }

  accept(kind: OrderKind, destinationId = 'demo_a'): void {
    const ref = { destinationId, eventId: `evt_${String(this.orders.size)}` };
    this.orders.set(ref.eventId, { ...ref, kind });
    this.enqueue(ref, 0);
  }

  enqueue(ref: MessageRef, delay: number): void {
    this.#schedule(this.now + delay, () => this.#handle(ref));
  }

  async advance(duration: number): Promise<void> {
    const end = this.now + duration;
    for (;;) {
      const next = this.#events[0];
      if (next === undefined || next.at > end) {
        break;
      }
      this.#events.shift();
      this.now = next.at;
      await next.run();
      this.#checkDeliveredStaysDelivered();
    }
    this.now = end;
  }

  async resendAll(): Promise<void> {
    for (const message of this.state.messages()) {
      if (await this.state.resend(message)) {
        this.enqueue(message, 0);
      }
    }
  }

  withStatusOtherThan(...expected: Message['status'][]): string[] {
    return [...this.orders.values()].flatMap(({ eventId, kind }) => {
      const status = this.state.messages().find((message) => message.eventId === eventId)?.status;
      return status !== undefined && expected.includes(status)
        ? []
        : [`${eventId} ${kind} ${status ?? 'lost'}`];
    });
  }

  #schedule(at: number, run: () => Promise<void>): void {
    this.#order += 1;
    const event = { at, order: this.#order, run };
    const index = this.#events.findIndex((other) => other.at > at);
    this.#events.splice(index === -1 ? this.#events.length : index, 0, event);
  }

  #respond(ref: MessageRef): DeliveryResponse {
    const kind = this.orders.get(ref.eventId)?.kind;
    const orderStatus = kind === 'invalid' ? 422 : kind === 'poison' ? 500 : 200;
    const status =
      this.mode === 'ok' || this.mode === 'losing' ? orderStatus : statusByMode[this.mode];
    if (status === 200) {
      this.processed.add(ref.eventId);
    }
    return this.mode === 'losing'
      ? { kind: 'timeout' }
      : { kind: 'response', status, retryAfter: null };
  }

  async #handle(ref: MessageRef): Promise<void> {
    const redeliver = () => {
      this.enqueue(ref, settings.visibilityTimeoutMs);
    };
    const claim = await this.state.claim(ref, this.now);
    if (claim.kind === 'later') {
      this.enqueue(ref, claim.at - this.now);
      return;
    }
    if (claim.kind !== 'claimed') {
      return;
    }
    const { state } = await this.state.getDestination(ref.destinationId);
    if (state === 'paused' || state === 'stopped') {
      this.violations.push(`${ref.eventId} was sent while delivery was ${state}`);
    }
    const fault = this.#handlerFaults.shift() ?? 'none';
    if (fault === 'crash_before_send') {
      redeliver();
      return;
    }
    if (fault === 'duplicate') {
      this.enqueue(ref, 0);
    }
    const outcome = classify(this.#respond(ref), this.now);
    if (fault === 'crash_after_send') {
      redeliver();
      return;
    }
    const finish = async () => {
      const result = await this.state.finish(ref, {
        leaseNumber: claim.leaseNumber,
        outcome,
        now: this.now,
        random: 0.5,
      });
      if (fault === 'crash_after_finish') {
        redeliver();
        return;
      }
      if (result.kind === 'recorded' && result.retryAt !== null) {
        this.enqueue(ref, result.retryAt - this.now);
      }
      if (result.kind === 'recorded' && result.runRecovery) {
        await this.#recover(ref.destinationId, `handler_${ref.eventId}`);
      }
    };
    if (fault === 'hang') {
      this.enqueue(ref, settings.leaseDurationMs + 1);
      this.#schedule(this.now + settings.leaseDurationMs + 20_000, finish);
      return;
    }
    await finish();
  }

  async #tick(): Promise<void> {
    this.#schedule(this.now + settings.healthIntervalMs, () => this.#tick());
    for (const message of this.state.messages()) {
      await this.state.expireWaiting(message, this.now);
    }
    const active = await this.state.listActive(this.now);
    await Promise.all(
      active.flatMap((id) => [this.#recover(id, 'tick_a'), this.#recover(id, 'tick_b')]),
    );
  }

  async #recover(destinationId: string, owner: string): Promise<void> {
    if (!(await this.state.lock(destinationId, owner, this.now))) {
      return;
    }
    for (let step = 0; step < 100; step += 1) {
      const destination = await this.state.getDestination(destinationId);
      const action = nextRecoveryAction(destination, this.now);
      if (action.kind === 'none') {
        break;
      }
      if (action.kind === 'check_health') {
        const healthy = this.mode !== 'down';
        await this.state.applyHealth(destinationId, destination.version, healthy, this.now);
        continue;
      }
      if (action.kind === 'close_portion') {
        await this.state.closePortion(destinationId, destination.version, this.now);
        continue;
      }
      const mode = action.kind === 'start_portion' ? action.mode : 'drain';
      const eventIds = this.#pickWaiting(destinationId, action.size, mode);
      if (action.kind === 'look_for_late_waiting' && eventIds.length === 0) {
        break;
      }
      const change = await this.state.startPortion(
        destinationId,
        destination.version,
        eventIds,
        this.now,
      );
      if (change.kind === 'conflict' || change.destination.portion === null) {
        continue;
      }
      if (this.#recoveryCrashes.shift() === true) {
        return;
      }
      for (const eventId of change.destination.portion.pending) {
        this.enqueue({ destinationId, eventId }, 0);
      }
      break;
    }
    await this.state.unlock(destinationId, owner);
  }

  #pickWaiting(destinationId: string, count: number, mode: 'probe' | 'drain'): string[] {
    const waiting = this.state
      .messages()
      .filter((message) => message.destinationId === destinationId && message.status === 'waiting');
    const ids = (messages: readonly Message[]) => messages.map((message) => message.eventId);
    if (mode === 'probe') {
      const byProbe = waiting.toSorted((a, b) => (a.lastProbedAt ?? 0) - (b.lastProbedAt ?? 0));
      return ids(byProbe.slice(0, count));
    }
    const byAge = waiting.toSorted((a, b) => a.receivedAt - b.receivedAt);
    const oldest = byAge.slice(0, Math.ceil(count / 2));
    const newest = byAge.slice(oldest.length).slice(-Math.floor(count / 2) || byAge.length);
    return ids([...oldest, ...newest].slice(0, count));
  }

  #checkDeliveredStaysDelivered(): void {
    for (const message of this.state.messages()) {
      if (message.status === 'delivered') {
        this.#delivered.add(message.eventId);
        if (!this.processed.has(message.eventId)) {
          this.violations.push(`${message.eventId} is delivered but the shop never processed it`);
        }
      } else if (this.#delivered.has(message.eventId)) {
        this.violations.push(`${message.eventId} left the delivered state`);
      }
    }
  }
}
