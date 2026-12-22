import type { AttentionItem, DestinationOverview, MessageStatus } from '@webhook-rescue/core';
import { and, asc, count, eq } from 'drizzle-orm';
import type { Database } from './database.ts';
import { events } from './schema.ts';

export class PostgresDestinationOverview implements DestinationOverview {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async countByStatus(destinationId: string): Promise<Record<MessageStatus, number>> {
    const rows = await this.#database
      .select({ status: events.status, messages: count() })
      .from(events)
      .where(eq(events.destinationId, destinationId))
      .groupBy(events.status);
    return {
      queued: 0,
      delivering: 0,
      retrying: 0,
      waiting: 0,
      delivered: 0,
      needs_attention: 0,
      ...Object.fromEntries(rows.map(({ status, messages }) => [status, messages])),
    };
  }

  listNeedsAttention(destinationId: string, limit: number): Promise<readonly AttentionItem[]> {
    return this.#database
      .select({
        eventId: events.eventId,
        attempts: events.attempts,
        receivedAt: events.receivedAt,
        lastAttemptAt: events.lastAttemptAt,
      })
      .from(events)
      .where(and(eq(events.destinationId, destinationId), eq(events.status, 'needs_attention')))
      .orderBy(asc(events.receivedAt), asc(events.eventId))
      .limit(limit);
  }
}
