import type { DeliveryResponse, Message, MessageRef } from '../../src/index.ts';
import { deliver, recover, settings, sweep } from '../../src/index.ts';
import {
  MemoryDeliveryState,
  MemoryOverdueMessages,
  MemoryWaitingList,
} from '../../testing/index.ts';

export type ShopMode = 'ok' | 'down' | 'broken' | 'missing' | 'rejecting' | 'losing' | 'busy';

export type OrderKind = 'good' | 'invalid' | 'poison';

export type HandlerFault =
  'none' | 'duplicate' | 'crash_before_send' | 'crash_after_send' | 'crash_after_finish' | 'hang';

type ScheduledEvent = { at: number; order: number; queued: boolean; run: () => Promise<void> };

const statusByMode: Record<ShopMode, number> = {
  ok: 200,
  down: 500,
  broken: 500,
  missing: 404,
  rejecting: 422,
  losing: 200,
  busy: 429,
};

const signingKey = Buffer.alloc(32, 1);
const payload = { body: Buffer.from('{}'), contentType: 'application/json' };

class SimulatedCrash extends Error {}

export class World {
  now = 1_800_000_000_000;
  mode: ShopMode = 'ok';
  readonly orders = new Map<string, MessageRef & { kind: OrderKind }>();
  readonly processed = new Set<string>();
  readonly violations: string[] = [];
  readonly state = new MemoryDeliveryState();
  readonly #overdue = new MemoryOverdueMessages(this.state);
  readonly #delivered = new Set<string>();
  #events: ScheduledEvent[] = [];
  readonly #handlerFaults: HandlerFault[];
  readonly #recoveryCrashes: boolean[];
  #order = 0;
  #breakdown: { ordersLeft: number; mode: ShopMode } | null = null;

  constructor(handlerFaults: readonly HandlerFault[], recoveryCrashes: readonly boolean[]) {
    this.#handlerFaults = [...handlerFaults];
    this.#recoveryCrashes = [...recoveryCrashes];
    this.#schedule(this.now, () => this.#tick());
  }

  accept(kind: OrderKind, destinationId = 'demo_a'): void {
    const ref = { destinationId, eventId: `evt_${String(this.orders.size)}` };
    this.orders.set(ref.eventId, { ...ref, kind });
    this.state.store(ref, this.now);
    this.enqueue(ref, 0);
  }

  enqueue(ref: MessageRef, delay: number): void {
    this.#schedule(this.now + delay, () => this.#handle(ref), true);
  }

  breakShopAfter(orders: number, mode: ShopMode): void {
    this.#breakdown = { ordersLeft: orders, mode };
  }

  loseQueue(): void {
    this.#events = this.#events.filter((event) => !event.queued);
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

  #schedule(at: number, run: () => Promise<void>, queued = false): void {
    this.#order += 1;
    const event = { at, order: this.#order, queued, run };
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
    const response: DeliveryResponse =
      this.mode === 'losing' ? { kind: 'timeout' } : { kind: 'response', status, retryAfter: null };
    if (status === 200) {
      this.#countDownToBreakdown();
    }
    return response;
  }

  #countDownToBreakdown(): void {
    if (this.#breakdown === null) {
      return;
    }
    this.#breakdown.ordersLeft -= 1;
    if (this.#breakdown.ordersLeft === 0) {
      this.mode = this.#breakdown.mode;
      this.#breakdown = null;
    }
  }

  async #handle(ref: MessageRef): Promise<void> {
    let fault: HandlerFault = 'none';
    const hanging = Promise.withResolvers<true>();
    const handling = deliver(ref, {
      signingKey,
      state: {
        claim: async (...input) => {
          const claim = await this.state.claim(...input);
          if (claim.kind === 'claimed') {
            await this.#checkDeliveryIsAllowed(ref);
            fault = this.#handlerFaults.shift() ?? 'none';
          }
          if (fault === 'duplicate') {
            this.enqueue(ref, 0);
          }
          return claim;
        },
        finish: async (...input) => {
          const result = await this.state.finish(...input);
          if (fault === 'crash_after_finish') {
            throw new SimulatedCrash();
          }
          return result;
        },
      },
      payloads: { get: () => Promise.resolve(payload) },
      sender: {
        send: async () => {
          if (fault === 'crash_before_send') {
            throw new SimulatedCrash();
          }
          const response = this.#respond(ref);
          if (fault === 'crash_after_send') {
            throw new SimulatedCrash();
          }
          if (fault === 'hang') {
            const awake = Promise.withResolvers<true>();
            this.enqueue(ref, settings.leaseDurationMs + 1);
            this.#schedule(this.now + settings.leaseDurationMs + 20_000, () => {
              awake.resolve(true);
              return handled;
            });
            hanging.resolve(true);
            await awake.promise;
          }
          return response;
        },
      },
      queue: {
        send: (item, delay) => {
          this.enqueue(item, delay);
          return Promise.resolve();
        },
      },
      recoverDestination: (id) => this.#recover(id, `handler_${ref.eventId}`),
      now: () => this.now,
      random: () => 0.5,
      report: () => undefined,
    });
    const handled = handling.then(
      (result) => {
        if (result.kind === 'return') {
          this.enqueue(ref, result.delayMs);
        }
      },
      (error: unknown) => {
        if (!(error instanceof SimulatedCrash)) {
          throw error;
        }
        this.enqueue(ref, settings.visibilityTimeoutMs);
      },
    );
    await Promise.race([handled, hanging.promise]);
  }

  async #checkDeliveryIsAllowed(ref: MessageRef): Promise<void> {
    const { state } = await this.state.getDestination(ref.destinationId);
    if (state === 'paused' || state === 'stopped') {
      this.violations.push(`${ref.eventId} was sent while delivery was ${state}`);
    }
  }

  async #tick(): Promise<void> {
    this.#schedule(this.now + settings.healthIntervalMs, () => this.#tick());
    const sweepOnce = () =>
      sweep({
        overdue: this.#overdue,
        state: this.state,
        queue: {
          send: (item, delay) => {
            this.enqueue(item, delay);
            return Promise.resolve();
          },
        },
        now: () => this.now,
        report: () => undefined,
      });
    await Promise.all([sweepOnce(), sweepOnce()]);
    const active = await this.state.listActive(this.now);
    await Promise.all(
      active.flatMap((id) => [this.#recover(id, 'tick_a'), this.#recover(id, 'tick_b')]),
    );
  }

  async #recover(destinationId: string, owner: string): Promise<void> {
    const { state } = this;
    let crashed: boolean | null = null;
    try {
      await recover(destinationId, owner, {
        state: {
          lock: (...input) => state.lock(...input),
          unlock: (...input) => (crashed === true ? Promise.resolve() : state.unlock(...input)),
          getDestination: (...input) => state.getDestination(...input),
          applyHealth: (...input) => state.applyHealth(...input),
          startPortion: (...input) => state.startPortion(...input),
          closePortion: (...input) => state.closePortion(...input),
        },
        waiting: new MemoryWaitingList(state),
        queue: {
          send: (item, delay) => {
            crashed ??= this.#recoveryCrashes.shift() ?? false;
            if (crashed) {
              return Promise.reject(new SimulatedCrash());
            }
            this.enqueue(item, delay);
            return Promise.resolve();
          },
        },
        health: { isHealthy: () => Promise.resolve(this.mode !== 'down') },
        now: () => this.now,
        report: () => undefined,
      });
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) {
        throw error;
      }
    }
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
