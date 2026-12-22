import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { DatabaseConnection } from '@webhook-rescue/adapters-local';
import {
  applyMigrations,
  BullQueue,
  connect,
  PostgresDeliveryState,
  PostgresDestinationOverview,
  PostgresPayloadStore,
} from '@webhook-rescue/adapters-local';
import type { QueueItem, ReceiveDependencies, SignedHeaders } from '@webhook-rescue/core';
import { deriveDestinationKey, settings, sign } from '@webhook-rescue/core';
import type { TemporaryDatabase, TemporaryQueue } from '@webhook-rescue/testing';
import { createTemporaryDatabase, createTemporaryQueue } from '@webhook-rescue/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApplication } from '../src/application.ts';

const masterKey = Buffer.alloc(32, 1);
const strangerKey = Buffer.alloc(32, 2);
const body = '{ "item": "Mug",  "quantity": 2 }';

describe('webhook receiver', () => {
  let temporary: TemporaryDatabase;
  let connection: DatabaseConnection;
  let payloads: PostgresPayloadStore;
  let temporaryQueue: TemporaryQueue;
  let queue: BullQueue;
  let consumer: ReturnType<BullQueue['consume']>;
  let received: QueueItem[];
  let baseUrl: string;
  const applications: NestFastifyApplication[] = [];
  let sourceNumber = 0;
  let source: string;

  const start = async (changes: Partial<ReceiveDependencies> = {}) => {
    const application = await createApplication(
      {
        masterKeys: [masterKey],
        payloads,
        state: new PostgresDeliveryState(connection.database),
        overview: new PostgresDestinationOverview(connection.database),
        queue,
        whenQueueFails: 'accept',
        now: Date.now,
        ...changes,
      },
      false,
    );
    applications.push(application);
    await application.listen(0, '127.0.0.1');
    return application.getUrl();
  };

  beforeAll(async () => {
    temporary = await createTemporaryDatabase();
    connection = connect(temporary.url);
    await applyMigrations(connection.database);
    payloads = new PostgresPayloadStore(connection.database);
    temporaryQueue = createTemporaryQueue();
    queue = new BullQueue(temporaryQueue);
    received = [];
    consumer = queue.consume(
      (item) => {
        received.push(item);
        return Promise.resolve({ kind: 'done' });
      },
      { concurrency: 5 },
    );
    baseUrl = await start();
  });

  afterAll(async () => {
    await Promise.all(applications.map((application) => application.close()));
    await consumer.close();
    await queue.close();
    await temporaryQueue.drop();
    await connection.close();
    await temporary.drop();
  });

  beforeEach(() => {
    sourceNumber += 1;
    source = `demo_${String(sourceNumber)}`;
  });

  const signed = (eventId: string, content = body, key = masterKey, now = Date.now()) =>
    sign(deriveDestinationKey(key, source), eventId, Buffer.from(content), now);

  const post = (
    headers: Partial<SignedHeaders>,
    { content = body, url = baseUrl, to = source, contentType = 'application/json' } = {},
  ) =>
    fetch(`${url}/webhooks/${to}`, {
      method: 'POST',
      body: Buffer.from(content),
      headers: { ...(contentType === '' ? {} : { 'content-type': contentType }), ...headers },
    });

  const stored = (eventId: string) => payloads.get({ destinationId: source, eventId });

  const queued = () => received.filter((item) => item.destinationId === source);

  it('stores the original bytes, queues the message and answers 200', async () => {
    const response = await post(signed('evt_1'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'evt_1' });
    expect((await stored('evt_1'))?.body.toString()).toBe(body);
    await vi.waitFor(() => {
      expect(queued()).toEqual([{ destinationId: source, eventId: 'evt_1', kind: 'normal' }]);
    });
  });

  it('answers 200 to a repeated webhook and keeps the first original', async () => {
    const other = '{"item":"Cup"}';
    expect((await post(signed('evt_1'))).status).toBe(200);
    expect((await post(signed('evt_1', other), { content: other })).status).toBe(200);
    expect((await stored('evt_1'))?.body.toString()).toBe(body);
    await vi.waitFor(() => {
      expect(queued()).toHaveLength(2);
    });
  });

  it('does not interpret the body, whatever its type is', async () => {
    const content = 'not json';
    for (const [index, contentType] of ['application/json', 'text/plain', ''].entries()) {
      const eventId = `evt_${String(index)}`;
      const response = await post(signed(eventId, content), { content, contentType });
      expect(response.status).toBe(200);
      expect((await stored(eventId))?.body.toString()).toBe(content);
    }
  });

  it('answers 401 to forged, changed, stale and unsigned webhooks and keeps nothing', async () => {
    const stale = Date.now() - settings.timestampToleranceMs - 1_000;
    const responses = await Promise.all([
      post(signed('evt_1', body, strangerKey)),
      post(signed('evt_1'), { content: `${body} ` }),
      post(signed('evt_1', body, masterKey, stale)),
      post({}),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401]);
    expect(await stored('evt_1')).toBeNull();
    expect(queued()).toEqual([]);
  });

  it('answers 404 to unknown sources and 413 to large bodies', async () => {
    expect((await post(signed('evt_1'), { to: 'shopify_a' })).status).toBe(404);
    const content = 'x'.repeat(settings.maxBodyBytes + 1);
    expect((await post(signed('evt_1', content), { content })).status).toBe(413);
    expect(await stored('evt_1')).toBeNull();
  });

  it('still answers 200 when Redis is down, because the message is stored', async () => {
    const brokenQueue = new BullQueue({ url: 'redis://127.0.0.1:1', name: temporaryQueue.name });
    const url = await start({ queue: brokenQueue });
    expect((await post(signed('evt_1'), { url })).status).toBe(200);
    expect(await stored('evt_1')).not.toBeNull();
    await brokenQueue.close().catch(() => undefined);
  });

  it('answers 500 without details when the database is down, so the sender repeats', async () => {
    const brokenConnection = connect('postgres://rescue:rescue@127.0.0.1:1/rescue');
    const url = await start({ payloads: new PostgresPayloadStore(brokenConnection.database) });
    const response = await post(signed('evt_1'), { url });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/insert|ECONNREFUSED|payloads/i);
    expect(queued()).toEqual([]);
    await brokenConnection.close();
  });

  it('reports its own health', async () => {
    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });
});
