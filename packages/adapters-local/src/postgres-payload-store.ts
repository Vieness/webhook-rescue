import type { MessageRef, Payload, PayloadStore } from '@webhook-rescue/core';
import { newMessage } from '@webhook-rescue/core';
import { and, eq } from 'drizzle-orm';
import type { Database } from './database.ts';
import { events, payloads } from './schema.ts';

export class PostgresPayloadStore implements PayloadStore {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  putIfAbsent(ref: MessageRef, payload: Payload, now: number): Promise<'stored' | 'exists'> {
    return this.#database.transaction(async (transaction) => {
      const stored = await transaction
        .insert(payloads)
        .values({
          destinationId: ref.destinationId,
          eventId: ref.eventId,
          body: Buffer.from(payload.body),
          contentType: payload.contentType,
        })
        .onConflictDoNothing()
        .returning({ eventId: payloads.eventId });
      await transaction.insert(events).values(newMessage(ref, now)).onConflictDoNothing();
      return stored.length > 0 ? 'stored' : 'exists';
    });
  }

  async get(ref: MessageRef): Promise<Payload | null> {
    const [row] = await this.#database
      .select({ body: payloads.body, contentType: payloads.contentType })
      .from(payloads)
      .where(and(eq(payloads.destinationId, ref.destinationId), eq(payloads.eventId, ref.eventId)));
    return row ?? null;
  }
}
