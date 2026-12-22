import type { DeliveryOutcome } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import {
  describeDeliveryStateContract,
  describeOverdueMessagesContract,
  describeWaitingListContract,
} from '@webhook-rescue/core/testing';
import type { TemporaryDatabase } from '@webhook-rescue/testing';
import { createTemporaryDatabase } from '@webhook-rescue/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseConnection } from '../src/index.ts';
import {
  applyMigrations,
  connect,
  PostgresDeliveryState,
  PostgresOverdueMessages,
  PostgresPayloadStore,
  PostgresWaitingList,
} from '../src/index.ts';

const start = 1_800_000_000_000;
const minute = 60_000;
const destinationId = 'demo_a';
const success: DeliveryOutcome = { kind: 'success' };
const failure: DeliveryOutcome = { kind: 'retry', overloaded: false, retryAfterMs: null };

let temporary: TemporaryDatabase;
let connection: DatabaseConnection;

beforeAll(async () => {
  temporary = await createTemporaryDatabase();
  connection = connect(temporary.url, 20);
  await applyMigrations(connection.database);
});

afterAll(async () => {
  await connection.close();
  await temporary.drop();
});

const createEmptyState = async () => {
  await connection.database.execute(sql`truncate events, payloads, destinations`);
  return new PostgresDeliveryState(connection.database);
};

describeDeliveryStateContract('PostgreSQL', createEmptyState);

describeWaitingListContract('PostgreSQL', async () => ({
  state: await createEmptyState(),
  waiting: new PostgresWaitingList(connection.database),
}));

describeOverdueMessagesContract('PostgreSQL', async () => ({
  state: await createEmptyState(),
  overdue: new PostgresOverdueMessages(connection.database),
  store: (ref, now) =>
    new PostgresPayloadStore(connection.database).putIfAbsent(
      ref,
      { body: Buffer.from('{}'), contentType: 'application/json' },
      now,
    ),
}));

describe('PostgresDeliveryState under concurrency', () => {
  let state: PostgresDeliveryState;
  const ref = (eventId: string) => ({ destinationId, eventId });
  const names = (count: number) => Array.from({ length: count }, (_, i) => `evt_${String(i)}`);

  beforeEach(async () => {
    state = await createEmptyState();
  });

  const deliver = async (eventId: string, outcome: DeliveryOutcome, now: number) => {
    const claim = await state.claim(ref(eventId), now);
    if (claim.kind !== 'claimed') {
      throw new Error(`${eventId} was not claimed: ${claim.kind}`);
    }
    return state.finish(ref(eventId), {
      leaseNumber: claim.leaseNumber,
      outcome,
      now,
      random: 0,
    });
  };

  const drainWith = async (eventIds: readonly string[]) => {
    await Promise.all(names(settings.failureStreak).map((id) => deliver(id, failure, start)));
    for (const eventId of ['probe', ...eventIds]) {
      await state.claim(ref(eventId), start);
    }
    const now = start + minute;
    await state.applyHealth(
      destinationId,
      (await state.getDestination(destinationId)).version,
      true,
      now,
    );
    await state.startPortion(
      destinationId,
      (await state.getDestination(destinationId)).version,
      ['probe'],
      now,
    );
    await deliver('probe', success, now);
    return now;
  };

  it('gives a new message to exactly one of twenty handlers', async () => {
    const results = await Promise.all(names(20).map(() => state.claim(ref('one'), start)));
    expect(results.filter((result) => result.kind === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result.kind === 'later')).toHaveLength(19);
  });

  it('counts every failure that arrives at the same time', async () => {
    const ids = names(settings.failureStreak);
    await Promise.all(ids.map((id) => state.claim(ref(id), start)));
    await Promise.all(
      ids.map((id) =>
        state.finish(ref(id), { leaseNumber: 1, outcome: failure, now: start, random: 0 }),
      ),
    );
    expect(await state.getDestination(destinationId)).toMatchObject({
      state: 'paused',
      reason: 'failures',
    });
  });

  it('starts one portion when two recoveries run together', async () => {
    const now = await drainWith(['one', 'two']);
    const { version } = await state.getDestination(destinationId);
    const results = await Promise.all([
      state.startPortion(destinationId, version, ['one', 'two'], now),
      state.startPortion(destinationId, version, ['one', 'two'], now),
    ]);
    expect(results.map((result) => result.kind).sort()).toEqual(['changed', 'conflict']);
  });

  it('asks for the next recovery step once when a portion ends all at once', async () => {
    const ids = names(20).map((id) => `wait_${id}`);
    const now = await drainWith(ids);
    const { version } = await state.getDestination(destinationId);
    await state.startPortion(destinationId, version, ids, now);
    const results = await Promise.all(ids.map((id) => deliver(id, success, now)));
    expect(
      results.filter((result) => result.kind === 'recorded' && result.runRecovery),
    ).toHaveLength(1);
    expect((await state.getDestination(destinationId)).portion).toBeNull();
  });

  it('survives claims, results and recovery competing for the same rows', async () => {
    const now = await drainWith(names(20).map((id) => `wait_${id}`));
    const { version } = await state.getDestination(destinationId);
    const ids = names(20).map((id) => `wait_${id}`);
    await state.startPortion(destinationId, version, ids, now);
    const outcomes = ids.map((_, index) => (index % 4 === 0 ? failure : success));
    await Promise.all([
      ...ids.map(async (id, index) => {
        const claim = await state.claim(ref(id), now);
        if (claim.kind === 'claimed') {
          await state.finish(ref(id), {
            leaseNumber: claim.leaseNumber,
            outcome: outcomes[index] ?? success,
            now,
            random: 0,
          });
        }
      }),
      ...ids.map((id) => state.claim(ref(id), now)),
      state.stop(destinationId, now),
      state.closePortion(destinationId, version + 1, now),
    ]);
    expect((await state.getDestination(destinationId)).state).toBe('stopped');
    const statuses = await Promise.all(
      ids.map(async (id) => (await state.getMessage(ref(id)))?.status),
    );
    expect(statuses).not.toContain('queued');
    expect(statuses).not.toContain(undefined);
  });

  it('keeps every field after a round trip and allows migrating twice', async () => {
    await deliver('one', failure, start + 123);
    expect(await state.getMessage(ref('one'))).toMatchObject({
      status: 'retrying',
      lastAttemptAt: start + 123,
      nextAttemptAt: start + 123 + 10_000,
      receivedAt: start + 123,
    });
    expect((await state.getDestination(destinationId)).failureStreak).toEqual(['one']);
    await applyMigrations(connection.database);
  });
});
