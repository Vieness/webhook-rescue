import type { MessageRef, OverdueMessages } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import type { Database } from './database.ts';
import { events } from './schema.ts';

const reference = { destinationId: events.destinationId, eventId: events.eventId };

export class PostgresOverdueMessages implements OverdueMessages {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  takeStuck(now: number, limit: number): Promise<readonly MessageRef[]> {
    const stuckBefore = now - settings.stuckAfterMs;
    return this.#database.transaction(async (transaction) => {
      const stuck = await transaction
        .select(reference)
        .from(events)
        .where(
          and(
            or(
              and(
                eq(events.status, 'queued'),
                isNull(events.portionId),
                lte(events.receivedAt, stuckBefore),
              ),
              and(eq(events.status, 'retrying'), lte(events.nextAttemptAt, stuckBefore)),
              and(
                eq(events.status, 'delivering'),
                lte(events.leaseUntil, now - settings.abandonedAfterMs),
              ),
            ),
            or(isNull(events.requeuedAt), lte(events.requeuedAt, stuckBefore)),
          ),
        )
        .orderBy(asc(events.receivedAt))
        .limit(limit)
        .for('update', { skipLocked: true });
      if (stuck.length > 0) {
        await transaction
          .update(events)
          .set({ requeuedAt: now })
          .where(
            or(
              ...stuck.map(({ destinationId, eventId }) =>
                and(eq(events.destinationId, destinationId), eq(events.eventId, eventId)),
              ),
            ),
          );
      }
      return stuck;
    });
  }

  listExpired(now: number, limit: number): Promise<readonly MessageRef[]> {
    return this.#database
      .select(reference)
      .from(events)
      .where(
        and(eq(events.status, 'waiting'), lte(events.firstWaitingAt, now - settings.maxWaitingMs)),
      )
      .orderBy(asc(events.firstWaitingAt))
      .limit(limit);
  }
}
