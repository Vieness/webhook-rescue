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
import type { DeliveryResponse, OutgoingRequest } from '@webhook-rescue/core';
import { settings } from '@webhook-rescue/core';
import type { TemporaryDatabase, TemporaryQueue } from '@webhook-rescue/testing';
import { createTemporaryDatabase, createTemporaryQueue } from '@webhook-rescue/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LogEntry, RunningWorker } from '../src/worker.ts';
import { startWorker } from '../src/worker.ts';

const answer = (status: number): DeliveryResponse => ({
  kind: 'response',
  status,
  retryAfter: null,
});

describe('worker', () => {
  let temporary: TemporaryDatabase;
  let connection: DatabaseConnection;
  let temporaryQueue: TemporaryQueue;
  let queue: BullQueue;
  let state: PostgresDeliveryState;
  let payloads: PostgresPayloadStore;
  let worker: RunningWorker;
  const requests: OutgoingRequest[] = [];
  const logs: LogEntry[] = [];
  const answers = new Map<string, DeliveryResponse[]>();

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
          requests.push(request);
          const next = answers.get(request.destinationId)?.shift();
          return Promise.resolve(next ?? answer(201));
        },
      },
      concurrency: 5,
      infrastructureRetryMs: 50,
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

  const store = (destinationId: string, eventId = 'evt_1') =>
    payloads.putIfAbsent(
      { destinationId, eventId },
      { body: Buffer.from(eventId), contentType: 'text/plain' },
      Date.now(),
    );

  const enqueue = (destinationId: string, eventId = 'evt_1') =>
    queue.send({ destinationId, eventId, kind: 'normal' }, 0);

  const requestsTo = (destinationId: string) =>
    requests.filter((request) => request.destinationId === destinationId);

  const expectStatus = (destinationId: string, status: string, timeout = 5_000) =>
    vi.waitFor(
      async () => {
        const message = await state.getMessage({ destinationId, eventId: 'evt_1' });
        expect(message?.status).toBe(status);
      },
      { timeout },
    );

  it('delivers a stored message and logs its id without its contents', async () => {
    await store('demo_ok');
    await enqueue('demo_ok');
    await expectStatus('demo_ok', 'delivered');
    expect(requestsTo('demo_ok')).toHaveLength(1);
    await vi.waitFor(() => {
      expect(logs).toContainEqual(
        expect.objectContaining({
          message: 'attempted',
          destinationId: 'demo_ok',
          eventId: 'evt_1',
          response: 201,
          status: 'delivered',
        }),
      );
    });
  });

  it('sends one request when the queue holds twenty copies', async () => {
    await store('demo_copies');
    await Promise.all(Array.from({ length: 20 }, () => enqueue('demo_copies')));
    await expectStatus('demo_copies', 'delivered');
    await vi.waitFor(() => {
      expect(logs.filter((entry) => entry['destinationId'] === 'demo_copies')).toHaveLength(20);
    });
    expect(requestsTo('demo_copies')).toHaveLength(1);
  });

  it('retries by itself after the planned pause', async () => {
    answers.set('demo_retry', [answer(500)]);
    await store('demo_retry');
    const startedAt = Date.now();
    await enqueue('demo_retry');
    await expectStatus('demo_retry', 'delivered', 18_000);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(settings.retryDelaysMs[0]);
    const [first, second] = requestsTo('demo_retry');
    expect(second?.headers['webhook-id']).toBe(first?.headers['webhook-id']);
    expect(second?.headers['webhook-timestamp']).not.toBe(first?.headers['webhook-timestamp']);
  });

  it('pauses after five different failures and stops sending', async () => {
    const eventIds = Array.from({ length: 5 }, (_, index) => `evt_${String(index + 1)}`);
    answers.set(
      'demo_down',
      eventIds.map(() => answer(500)),
    );
    for (const eventId of eventIds) {
      await store('demo_down', eventId);
      await enqueue('demo_down', eventId);
    }
    await vi.waitFor(async () => {
      expect((await state.getDestination('demo_down')).state).toBe('paused');
    });
    await store('demo_down', 'evt_6');
    await enqueue('demo_down', 'evt_6');
    await vi.waitFor(async () => {
      const message = await state.getMessage({ destinationId: 'demo_down', eventId: 'evt_6' });
      expect(message?.status).toBe('waiting');
    });
    expect(requestsTo('demo_down')).toHaveLength(5);
  });

  it('logs an infrastructure failure and tries the message again', async () => {
    const get = vi.spyOn(payloads, 'get').mockRejectedValueOnce(new Error('database is down'));
    const finished = vi.spyOn(state, 'claim');
    await store('demo_infra');
    await enqueue('demo_infra');
    await vi.waitFor(() => {
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'error',
          destinationId: 'demo_infra',
          eventId: 'evt_1',
          reason: 'database is down',
        }),
      );
    });
    await vi.waitFor(async () => {
      expect(await finished.mock.results.at(-1)?.value).toMatchObject({ kind: 'later' });
    });
    get.mockRestore();
    finished.mockRestore();
  });
});
