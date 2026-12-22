import type {
  ClaimResult,
  DeliveryState,
  Destination,
  FinishInput,
  FinishResult,
  Message,
  MessageRef,
  VersionedChange,
} from '@webhook-rescue/core';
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
  releaseToWaiting,
  resend,
  resume,
  settings,
  startPortion,
  stop,
} from '@webhook-rescue/core';
import { and, asc, eq, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import type { Database } from './database.ts';
import { destinations, events } from './schema.ts';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type DestinationRow = typeof destinations.$inferSelect;

function toDestination(row: DestinationRow): Destination {
  const { lockedBy, lockedUntil, ...destination } = row;
  return destination;
}

function toMessage({ requeuedAt, ...message }: typeof events.$inferSelect): Message {
  return message;
}

function toDestinationRow(destination: Destination) {
  return {
    ...destination,
    failureStreak: [...destination.failureStreak],
    badDataStreak: [...destination.badDataStreak],
  };
}

function matches(ref: MessageRef) {
  return and(eq(events.destinationId, ref.destinationId), eq(events.eventId, ref.eventId));
}

async function lockDestination(
  transaction: Transaction,
  destinationId: string,
  strength: 'share' | 'update',
): Promise<Destination> {
  const read = () =>
    transaction
      .select()
      .from(destinations)
      .where(eq(destinations.destinationId, destinationId))
      .for(strength);
  const [existing] = await read();
  if (existing) {
    return toDestination(existing);
  }
  await transaction
    .insert(destinations)
    .values(toDestinationRow(newDestination(destinationId)))
    .onConflictDoNothing();
  const [created] = await read();
  if (!created) {
    throw new Error(`Destination ${destinationId} could not be created`);
  }
  return toDestination(created);
}

async function lockMessage(transaction: Transaction, ref: MessageRef): Promise<Message | null> {
  const [row] = await transaction.select().from(events).where(matches(ref)).for('update');
  return row ? toMessage(row) : null;
}

async function lockMessages(
  transaction: Transaction,
  destinationId: string,
  eventIds: readonly string[],
): Promise<Message[]> {
  if (eventIds.length === 0) {
    return [];
  }
  const rows = await transaction
    .select()
    .from(events)
    .where(and(eq(events.destinationId, destinationId), inArray(events.eventId, [...eventIds])))
    .orderBy(asc(events.eventId))
    .for('update');
  return rows.map(toMessage);
}

async function saveMessage(transaction: Transaction, message: Message): Promise<void> {
  await transaction.update(events).set(message).where(matches(message));
}

async function saveDestination(transaction: Transaction, destination: Destination): Promise<void> {
  await transaction
    .update(destinations)
    .set(toDestinationRow(destination))
    .where(eq(destinations.destinationId, destination.destinationId));
}

async function release(
  transaction: Transaction,
  destinationId: string,
  eventIds: readonly string[],
  now: number,
): Promise<void> {
  for (const message of await lockMessages(transaction, destinationId, eventIds)) {
    const released = releaseToWaiting(message, now);
    if (released !== message) {
      await saveMessage(transaction, released);
    }
  }
}

export class PostgresDeliveryState implements DeliveryState {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  claim(ref: MessageRef, now: number): Promise<ClaimResult> {
    return this.#database.transaction(async (transaction) => {
      const destination = await lockDestination(transaction, ref.destinationId, 'share');
      let message = await lockMessage(transaction, ref);
      if (!message) {
        await transaction.insert(events).values(newMessage(ref, now)).onConflictDoNothing();
        message = await lockMessage(transaction, ref);
      }
      if (!message) {
        throw new Error(`Message ${ref.eventId} could not be created`);
      }
      const decision = decideClaim(message, destination, now);
      if (decision.message !== message) {
        await saveMessage(transaction, decision.message);
      }
      return decision.result;
    });
  }

  finish(ref: MessageRef, input: FinishInput): Promise<FinishResult> {
    return this.#database.transaction(async (transaction) => {
      const destination = await lockDestination(transaction, ref.destinationId, 'update');
      const message = await lockMessage(transaction, ref);
      if (!message) {
        return { kind: 'stale' };
      }
      const decision = decideFinish(message, destination, input);
      if (decision.result.kind === 'recorded') {
        await saveMessage(transaction, decision.message);
        if (decision.destination !== destination) {
          await saveDestination(transaction, decision.destination);
        }
        await release(transaction, ref.destinationId, decision.release, input.now);
      }
      return decision.result;
    });
  }

  async getMessage(ref: MessageRef): Promise<Message | null> {
    const [row] = await this.#database.select().from(events).where(matches(ref));
    return row ? toMessage(row) : null;
  }

  async getDestination(destinationId: string): Promise<Destination> {
    const [row] = await this.#database
      .select()
      .from(destinations)
      .where(eq(destinations.destinationId, destinationId));
    return row ? toDestination(row) : newDestination(destinationId);
  }

  async listActive(now: number): Promise<readonly string[]> {
    const rows = await this.#database
      .select({ destinationId: destinations.destinationId })
      .from(destinations)
      .where(
        or(
          inArray(destinations.state, ['paused', 'probing', 'draining']),
          and(
            eq(destinations.state, 'open'),
            gte(destinations.openedAt, now - settings.lateWaitingCheckMs),
          ),
        ),
      );
    return rows.map((row) => row.destinationId);
  }

  lock(destinationId: string, owner: string, now: number): Promise<boolean> {
    return this.#database.transaction(async (transaction) => {
      await lockDestination(transaction, destinationId, 'update');
      const locked = await transaction
        .update(destinations)
        .set({ lockedBy: owner, lockedUntil: now + settings.recoveryLockMs })
        .where(
          and(
            eq(destinations.destinationId, destinationId),
            or(
              isNull(destinations.lockedBy),
              eq(destinations.lockedBy, owner),
              lte(destinations.lockedUntil, now),
            ),
          ),
        )
        .returning({ destinationId: destinations.destinationId });
      return locked.length > 0;
    });
  }

  async unlock(destinationId: string, owner: string): Promise<void> {
    await this.#database
      .update(destinations)
      .set({ lockedBy: null, lockedUntil: null })
      .where(and(eq(destinations.destinationId, destinationId), eq(destinations.lockedBy, owner)));
  }

  applyHealth(id: string, version: number, healthy: boolean, now: number) {
    return this.#change(id, version, (destination) =>
      Promise.resolve(applyHealth(destination, healthy, now)),
    );
  }

  startPortion(id: string, version: number, eventIds: readonly string[], now: number) {
    return this.#change(id, version, async (destination, transaction) => {
      const messages = await lockMessages(transaction, id, eventIds);
      const waiting = messages.filter((message) => message.status === 'waiting');
      const next = startPortion(
        destination,
        waiting.map((message) => message.eventId),
        now,
      );
      if (next.portion !== null && next.portion.id !== destination.portion?.id) {
        for (const message of waiting) {
          await saveMessage(transaction, joinPortion(message, next.portion.id));
        }
      }
      return next;
    });
  }

  closePortion(id: string, version: number, now: number) {
    return this.#change(id, version, async (destination, transaction) => {
      await release(transaction, id, destination.portion?.pending ?? [], now);
      return closePortion(destination, now);
    });
  }

  expireWaiting(ref: MessageRef, now: number): Promise<boolean> {
    return this.#updateMessage(ref, (message) => expireWaiting(message, now));
  }

  resend(ref: MessageRef): Promise<boolean> {
    return this.#updateMessage(ref, resend);
  }

  stop(id: string, now: number): Promise<void> {
    return this.#updateDestination(id, async (destination, transaction) => {
      await release(transaction, id, destination.portion?.pending ?? [], now);
      return stop(destination, 'manual');
    });
  }

  resume(id: string, now: number): Promise<void> {
    return this.#updateDestination(id, (destination) => Promise.resolve(resume(destination, now)));
  }

  checkSoon(id: string, now: number): Promise<void> {
    return this.#updateDestination(id, (destination) =>
      Promise.resolve(checkSoon(destination, now)),
    );
  }

  #updateMessage(ref: MessageRef, update: (message: Message) => Message): Promise<boolean> {
    return this.#database.transaction(async (transaction) => {
      const message = await lockMessage(transaction, ref);
      if (!message) {
        return false;
      }
      const next = update(message);
      if (next === message) {
        return false;
      }
      await saveMessage(transaction, next);
      return true;
    });
  }

  #updateDestination(
    id: string,
    update: (destination: Destination, transaction: Transaction) => Promise<Destination>,
  ): Promise<void> {
    return this.#database.transaction(async (transaction) => {
      const destination = await lockDestination(transaction, id, 'update');
      await saveDestination(transaction, await update(destination, transaction));
    });
  }

  #change(
    id: string,
    version: number,
    update: (destination: Destination, transaction: Transaction) => Promise<Destination>,
  ): Promise<VersionedChange> {
    return this.#database.transaction(async (transaction) => {
      const current = await lockDestination(transaction, id, 'update');
      if (current.version !== version) {
        return { kind: 'conflict' };
      }
      const destination = await update(current, transaction);
      await saveDestination(transaction, destination);
      return { kind: 'changed', destination };
    });
  }
}
