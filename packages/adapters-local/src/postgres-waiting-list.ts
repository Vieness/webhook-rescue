import type { PickMode, WaitingList } from '@webhook-rescue/core';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Database } from './database.ts';
import { events } from './schema.ts';

export class PostgresWaitingList implements WaitingList {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async pick(destinationId: string, count: number, mode: PickMode): Promise<readonly string[]> {
    const select = () =>
      this.#database
        .select({ eventId: events.eventId })
        .from(events)
        .where(and(eq(events.destinationId, destinationId), eq(events.status, 'waiting')));
    if (mode === 'probe') {
      const rows = await select()
        .orderBy(
          sql`${events.lastProbedAt} asc nulls first`,
          asc(events.receivedAt),
          asc(events.eventId),
        )
        .limit(count);
      return rows.map((row) => row.eventId);
    }
    const oldest = await select()
      .orderBy(asc(events.receivedAt), asc(events.eventId))
      .limit(Math.ceil(count / 2));
    const newest = await select()
      .orderBy(desc(events.receivedAt), desc(events.eventId))
      .limit(Math.floor(count / 2));
    return [...new Set([...oldest, ...newest].map((row) => row.eventId))];
  }
}
