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
import type { DeliveryOutcome } from '@webhook-rescue/core';
import { deriveControlKey, deriveDestinationKey, sign } from '@webhook-rescue/core';
import type { TemporaryDatabase, TemporaryQueue } from '@webhook-rescue/testing';
import { createTemporaryDatabase, createTemporaryQueue } from '@webhook-rescue/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '../src/application.ts';

const masterKey = Buffer.alloc(32, 1);

describe('manual control', () => {
  let temporary: TemporaryDatabase;
  let connection: DatabaseConnection;
  let temporaryQueue: TemporaryQueue;
  let queue: BullQueue;
  let state: PostgresDeliveryState;
  let application: NestFastifyApplication;
  let baseUrl: string;
  let number = 0;
  let id: string;

  beforeAll(async () => {
    temporary = await createTemporaryDatabase();
    connection = connect(temporary.url);
    await applyMigrations(connection.database);
    temporaryQueue = createTemporaryQueue();
    queue = new BullQueue(temporaryQueue);
    state = new PostgresDeliveryState(connection.database);
    application = await createApplication(
      {
        masterKeys: [masterKey],
        payloads: new PostgresPayloadStore(connection.database),
        overview: new PostgresDestinationOverview(connection.database),
        state,
        queue,
        whenQueueFails: 'accept',
        now: Date.now,
      },
      false,
    );
    await application.listen(0, '127.0.0.1');
    baseUrl = await application.getUrl();
  });

  afterAll(async () => {
    await application.close();
    await queue.close();
    await temporaryQueue.drop();
    await connection.close();
    await temporary.drop();
  });

  beforeEach(() => {
    number += 1;
    id = `demo_${String(number)}`;
  });

  const request = (path: string, body?: string, key = deriveControlKey(masterKey, id)) =>
    fetch(`${baseUrl}/destinations/${path}`, {
      ...(body === undefined ? {} : { method: 'POST', body }),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...sign(key, 'control', Buffer.from(body ?? ''), Date.now()),
      },
    });

  const act = (action: object) => request(`${id}/actions`, JSON.stringify(action));

  const show = async () => (await request(id)).json();

  const finish = async (eventId: string, outcome: DeliveryOutcome) => {
    const ref = { destinationId: id, eventId };
    const claim = await state.claim(ref, Date.now());
    if (claim.kind !== 'claimed') {
      throw new Error(claim.kind);
    }
    const { leaseNumber } = claim;
    await state.finish(ref, { leaseNumber, outcome, now: Date.now(), random: 0 });
  };

  it('shows the state, the counts and the messages that need attention', async () => {
    await finish('good', { kind: 'success' });
    await finish('bad_1', { kind: 'bad_data' });
    await finish('bad_2', { kind: 'bad_data' });
    expect(await show()).toMatchObject({
      state: 'open',
      reason: null,
      messages: { delivered: 1, needs_attention: 2, waiting: 0, queued: 0 },
      needsAttention: [{ eventId: 'bad_1' }, { eventId: 'bad_2' }],
    });
  });

  it('sends a message again once', async () => {
    await finish('bad', { kind: 'bad_data' });
    const response = await act({ action: 'resend', eventId: 'bad' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queued: true });
    expect(await show()).toMatchObject({ messages: { queued: 1 }, needsAttention: [] });
    expect((await act({ action: 'resend', eventId: 'bad' })).status).toBe(409);
    expect((await act({ action: 'resend', eventId: 'unknown' })).status).toBe(409);
  });

  it('stops and resumes delivery', async () => {
    expect(await (await act({ action: 'stop' })).json()).toEqual({ state: 'stopped' });
    expect(await show()).toMatchObject({ state: 'stopped', reason: 'manual' });
    expect(await (await act({ action: 'check' })).json()).toEqual({ state: 'stopped' });
    expect(await (await act({ action: 'resume' })).json()).toEqual({ state: 'paused' });
  });

  it('refuses foreign keys and unknown destinations and changes nothing', async () => {
    const stop = JSON.stringify({ action: 'stop' });
    const orderKey = deriveDestinationKey(masterKey, id);
    expect((await request(`${id}/actions`, stop, orderKey)).status).toBe(401);
    expect((await request(id, undefined, orderKey)).status).toBe(401);
    expect((await fetch(`${baseUrl}/destinations/${id}`)).status).toBe(401);
    expect((await request('shopify_a')).status).toBe(404);
    expect(await show()).toMatchObject({ state: 'open' });
  });

  it.each([
    '',
    '{',
    '{"action":"delete"}',
    '{"action":"resend"}',
    '{"action":"resend","eventId":"a b"}',
  ])('answers 422 to the action %j', async (body) => {
    expect((await request(`${id}/actions`, body)).status).toBe(422);
  });
});
