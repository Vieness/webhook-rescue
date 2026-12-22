import type { TemporaryDatabase } from '@webhook-rescue/testing';
import { createTemporaryDatabase } from '@webhook-rescue/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseConnection } from '../src/index.ts';
import {
  applyMigrations,
  connect,
  PostgresDeliveryState,
  PostgresPayloadStore,
} from '../src/index.ts';

const now = 1_800_000_000_000;

describe('PostgresPayloadStore', () => {
  let temporary: TemporaryDatabase;
  let connection: DatabaseConnection;
  let store: PostgresPayloadStore;
  let state: PostgresDeliveryState;

  beforeAll(async () => {
    temporary = await createTemporaryDatabase();
    connection = connect(temporary.url, 20);
    await applyMigrations(connection.database);
    store = new PostgresPayloadStore(connection.database);
    state = new PostgresDeliveryState(connection.database);
  });

  afterAll(async () => {
    await connection.close();
    await temporary.drop();
  });

  it('returns exactly the bytes it was given', async () => {
    const ref = { destinationId: 'demo_a', eventId: 'bytes' };
    const body = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
    expect(await store.putIfAbsent(ref, { body, contentType: 'text/plain' }, now)).toBe('stored');
    const stored = await store.get(ref);
    expect(stored?.contentType).toBe('text/plain');
    expect(body.equals(stored?.body ?? Buffer.alloc(0))).toBe(true);
  });

  it('keeps the first original and creates one message when copies arrive at once', async () => {
    const ref = { destinationId: 'demo_a', eventId: 'copies' };
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, copy) =>
        store.putIfAbsent(ref, { body: Buffer.from(String(copy)), contentType: 'a' }, now + copy),
      ),
    );
    const winner = results.indexOf('stored');
    expect(results.filter((result) => result === 'stored')).toHaveLength(1);
    expect((await store.get(ref))?.body.toString()).toBe(String(winner));
    expect(await state.getMessage(ref)).toMatchObject({
      status: 'queued',
      receivedAt: now + winner,
    });
  });

  it('does not touch the state of a message that is already moving', async () => {
    const ref = { destinationId: 'demo_a', eventId: 'moving' };
    const payload = { body: Buffer.from('{}'), contentType: 'application/json' };
    await store.putIfAbsent(ref, payload, now);
    expect((await state.claim(ref, now)).kind).toBe('claimed');
    const before = await state.getMessage(ref);
    expect(await store.putIfAbsent(ref, payload, now + 1)).toBe('exists');
    expect(await state.getMessage(ref)).toEqual(before);
  });

  it('separates equal ids of different destinations', async () => {
    const ref = { destinationId: 'demo_a', eventId: 'shared' };
    await store.putIfAbsent(ref, { body: Buffer.from('a'), contentType: 'a' }, now);
    expect(await store.get({ ...ref, destinationId: 'demo_b' })).toBeNull();
  });
});
