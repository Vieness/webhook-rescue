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

const destinationId = 'demo_a';
const eventIds = Array.from({ length: 20 }, (_, index) => `evt_${String(index)}`);

let temporary: TemporaryDatabase;
let connection: DatabaseConnection;
let temporaryQueue: TemporaryQueue;
let queue: BullQueue;
let workers: RunningWorker[];
let state: PostgresDeliveryState;
let payloads: PostgresPayloadStore;
let shopWorks = false;
let clockOffset = 0;
let healthChecks = 0;
const attempts: string[] = [];
const orders: string[] = [];
const logs: LogEntry[] = [];

beforeAll(async () => {
  temporary = await createTemporaryDatabase();
  connection = connect(temporary.url, 20);
  await applyMigrations(connection.database);
  temporaryQueue = createTemporaryQueue();
  queue = new BullQueue(temporaryQueue);
  state = new PostgresDeliveryState(connection.database);
  payloads = new PostgresPayloadStore(connection.database);
  workers = [1, 2].map(() =>
    startWorker({
      signingKey: Buffer.alloc(32, 1),
      state,
      payloads,
      waiting: new PostgresWaitingList(connection.database),
      overdue: new PostgresOverdueMessages(connection.database),
      queue,
      sender: {
        send: (request) => {
          const eventId = request.headers['webhook-id'];
          attempts.push(eventId);
          if (shopWorks) {
            orders.push(eventId);
          }
          return Promise.resolve({
            kind: 'response',
            status: shopWorks ? 201 : 500,
            retryAfter: null,
          });
        },
      },
      health: {
        isHealthy: () => {
          healthChecks += 1;
          return Promise.resolve(shopWorks);
        },
      },
      concurrency: 5,
      recoveryIntervalMs: 50,
      now: () => Date.now() + clockOffset,
      random: () => 0,
      log: (entry) => {
        logs.push(entry);
      },
    }),
  );
});

afterAll(async () => {
  await Promise.all(workers.map((worker) => worker.close()));
  await queue.close();
  await temporaryQueue.drop();
  await connection.close();
  await temporary.drop();
});

const destinationState = async () => (await state.getDestination(destinationId)).state;

it('delivers every order once by itself after the shop comes back', async () => {
  for (const eventId of eventIds) {
    const ref = { destinationId, eventId };
    await payloads.putIfAbsent(ref, { body: Buffer.from('{}'), contentType: 'a' }, Date.now());
    await queue.send({ ...ref, kind: 'normal' }, 0);
  }
  await vi.waitFor(async () => {
    expect(await destinationState()).toBe('paused');
  });
  expect(healthChecks).toBe(0);

  clockOffset += settings.healthIntervalMs;
  await vi.waitFor(() => {
    expect(healthChecks).toBeGreaterThan(0);
  });
  const attemptsWhileDown = attempts.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(healthChecks).toBe(1);
  expect(attempts).toHaveLength(attemptsWhileDown);
  expect(await destinationState()).toBe('paused');

  shopWorks = true;
  clockOffset += settings.healthIntervalMs;
  await vi.waitFor(
    async () => {
      expect(orders.toSorted()).toEqual(eventIds.toSorted());
      expect(await destinationState()).toBe('open');
    },
    { timeout: 18_000, interval: 100 },
  );

  const portions = logs.filter((entry) => entry.message === 'portion started');
  expect(portions[0]).toMatchObject({ destinationId, size: 1, state: 'probing' });
  expect(portions[1]).toMatchObject({ size: 5, state: 'draining' });
  expect(portions.every((entry) => Number(entry['size']) <= 20)).toBe(true);
  expect(logs.filter((entry) => entry.level === 'error')).toEqual([]);
});
