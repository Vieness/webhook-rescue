import type { DatabaseConnection } from '@webhook-rescue/adapters-local';
import {
  applyMigrations,
  BullQueue,
  connect,
  PostgresDeliveryState,
  PostgresOverdueMessages,
  PostgresPayloadStore,
  PostgresWaitingList,
} from '@webhook-rescue/adapters-local';
import { settings } from '@webhook-rescue/core';
import type { TemporaryDatabase, TemporaryQueue } from '@webhook-rescue/testing';
import { createTemporaryDatabase, createTemporaryQueue } from '@webhook-rescue/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { LogEntry, RunningWorker } from '../src/worker.ts';
import { startWorker } from '../src/worker.ts';

let temporary: TemporaryDatabase;
let connection: DatabaseConnection;
let temporaryQueue: TemporaryQueue;
let queue: BullQueue;
let worker: RunningWorker;
let state: PostgresDeliveryState;
let payloads: PostgresPayloadStore;
const sent: string[] = [];
const logs: LogEntry[] = [];

beforeAll(async () => {
  temporary = await createTemporaryDatabase();
  connection = connect(temporary.url);
  await applyMigrations(connection.database);
  temporaryQueue = createTemporaryQueue();
  queue = new BullQueue(temporaryQueue);
  state = new PostgresDeliveryState(connection.database);
  payloads = new PostgresPayloadStore(connection.database);
  worker = startWorker({
    signingKey: Buffer.alloc(32, 1),
    state,
    payloads,
    waiting: new PostgresWaitingList(connection.database),
    overdue: new PostgresOverdueMessages(connection.database),
    health: { isHealthy: () => Promise.resolve(false) },
    queue,
    sender: {
      send: (request) => {
        sent.push(request.headers['webhook-id']);
        return Promise.resolve({ kind: 'response', status: 201, retryAfter: null });
      },
    },
    concurrency: 5,
    recoveryIntervalMs: 50,
    now: Date.now,
    random: () => 0,
    log: (entry) => {
      logs.push(entry);
    },
  });
});

afterAll(async () => {
  await worker.close();
  await queue.close();
  await temporaryQueue.drop();
  await connection.close();
  await temporary.drop();
});

const store = (destinationId: string, eventId: string, age: number) =>
  payloads.putIfAbsent(
    { destinationId, eventId },
    { body: Buffer.from('{}'), contentType: 'application/json' },
    Date.now() - age,
  );

it('delivers a message that never reached the queue, once', async () => {
  await store('demo_a', 'fresh', 0);
  await store('demo_a', 'stuck', settings.stuckAfterMs);
  await vi.waitFor(async () => {
    const message = await state.getMessage({ destinationId: 'demo_a', eventId: 'stuck' });
    expect(message?.status).toBe('delivered');
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(sent).toEqual(['stuck']);
  expect(logs).toContainEqual({
    level: 'warn',
    message: 'requeued',
    destinationId: 'demo_a',
    eventId: 'stuck',
  });
});

it('hands a message that waited for three days to a person', async () => {
  const ref = { destinationId: 'demo_b', eventId: 'forgotten' };
  const longAgo = Date.now() - settings.maxWaitingMs;
  await state.stop('demo_b', longAgo);
  await state.claim(ref, longAgo);
  await vi.waitFor(async () => {
    expect((await state.getMessage(ref))?.status).toBe('needs_attention');
  });
  expect(logs).toContainEqual({ level: 'warn', message: 'expired', ...ref });
});
