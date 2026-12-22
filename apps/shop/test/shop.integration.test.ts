import type { AddressInfo } from 'node:net';
import type { SignedHeaders } from '@webhook-rescue/core';
import { deriveControlKey, deriveDestinationKey, settings, sign } from '@webhook-rescue/core';
import type { TemporaryDatabase } from '@webhook-rescue/testing';
import { createTemporaryDatabase } from '@webhook-rescue/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ShopMode } from '../src/mode.ts';
import { createShopServer } from '../src/server.ts';
import { ShopStore } from '../src/store.ts';

const oldKey = Buffer.alloc(32, 1);
const newKey = Buffer.alloc(32, 2);
const strangerKey = Buffer.alloc(32, 3);
const validOrder = JSON.stringify({ item: 'Mug', quantity: 2 });

describe('demo shop', () => {
  let temporary: TemporaryDatabase;
  let store: ShopStore;
  let server: FastifyInstance;
  let baseUrl: string;
  let shopNumber = 0;
  let shopId: string;

  beforeAll(async () => {
    temporary = await createTemporaryDatabase();
    store = new ShopStore(temporary.url);
    await store.migrate();
    server = createShopServer({ store, masterKeys: [newKey, oldKey] });
    await server.listen({ host: '127.0.0.1', port: 0 });
    baseUrl = `http://127.0.0.1:${String((server.server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await server.close();
    await store.close();
    await temporary.drop();
  });

  beforeEach(() => {
    shopNumber += 1;
    shopId = `demo_${String(shopNumber)}`;
  });

  const signOrder = (eventId: string, body: string, masterKey = newKey, id = shopId) =>
    sign(deriveDestinationKey(masterKey, id), eventId, Buffer.from(body), Date.now());

  const post = (body: string, headers: Partial<SignedHeaders>, id = shopId) =>
    fetch(`${baseUrl}/shops/${id}/orders`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const order = (eventId: string, body = validOrder) => post(body, signOrder(eventId, body));

  const control = (method: string, path: string, body?: string, masterKey = newKey) =>
    fetch(`${baseUrl}/shops/${shopId}/${path}`, {
      method,
      ...(body === undefined ? {} : { body }),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...sign(
          deriveControlKey(masterKey, shopId),
          'control',
          Buffer.from(body ?? ''),
          Date.now(),
        ),
      },
    });

  const setMode = async (mode: ShopMode) => {
    const response = await control('PUT', 'mode', JSON.stringify({ mode }));
    expect(response.status).toBe(200);
  };

  const summary = async () => (await control('GET', 'summary')).json();

  it('creates an order from a signed request', async () => {
    expect((await order('evt_1')).status).toBe(201);
    expect(await summary()).toEqual({ mode: 'ok', duplicates: 0, eventIds: ['evt_1'] });
  });

  it('answers a repeated order with 200 and does not create it again', async () => {
    await order('evt_1');
    expect((await order('evt_1')).status).toBe(200);
    expect(await summary()).toMatchObject({ duplicates: 1, eventIds: ['evt_1'] });
  });

  it('creates one order when the same one arrives twenty times at once', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => order('evt_1')));
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 200)).toHaveLength(19);
    expect(await summary()).toMatchObject({ duplicates: 19, eventIds: ['evt_1'] });
  });

  it('treats equal contents with different ids as different orders', async () => {
    await order('evt_1');
    await order('evt_2');
    expect(await summary()).toMatchObject({ duplicates: 0, eventIds: ['evt_1', 'evt_2'] });
  });

  it('refuses unsigned, foreign, changed and stale requests and stores nothing', async () => {
    const stale = sign(
      deriveDestinationKey(newKey, shopId),
      'evt_1',
      Buffer.from(validOrder),
      Date.now() - settings.timestampToleranceMs - 1_000,
    );
    const responses = await Promise.all([
      post(validOrder, {}),
      post(validOrder, signOrder('evt_1', validOrder, strangerKey)),
      post(`${validOrder} `, signOrder('evt_1', validOrder)),
      post(validOrder, signOrder('evt_1', validOrder, newKey, 'demo_other')),
      post(validOrder, stale),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
    expect(await summary()).toMatchObject({ eventIds: [] });
  });

  it('accepts both keys while they are rotated', async () => {
    expect((await post(validOrder, signOrder('evt_1', validOrder, oldKey))).status).toBe(201);
    expect((await post(validOrder, signOrder('evt_2', validOrder, newKey))).status).toBe(201);
  });

  it('answers 400, 422 and 413 to orders it cannot use', async () => {
    expect((await order('evt_1', '{"item":')).status).toBe(400);
    expect((await order('evt_1', '{"item":"Mug","quantity":0}')).status).toBe(422);
    expect((await order('evt_1', '"text"')).status).toBe(422);
    const withNull = JSON.stringify({ item: 'Mug\0', quantity: 1 });
    expect((await order('evt_1', withNull)).status).toBe(422);
    expect((await order('evt_1', 'x'.repeat(settings.maxBodyBytes + 1))).status).toBe(413);
    expect(await summary()).toMatchObject({ eventIds: [] });
  });

  it.each([
    { mode: 'down', health: 503, orders: 500 },
    { mode: 'broken', health: 200, orders: 500 },
    { mode: 'missing', health: 200, orders: 404 },
    { mode: 'rejecting', health: 200, orders: 422 },
    { mode: 'busy', health: 200, orders: 429 },
  ] as const)('fails as $mode and recovers', async ({ mode, health, orders }) => {
    await setMode(mode);
    expect((await fetch(`${baseUrl}/shops/${shopId}/health`)).status).toBe(health);
    const response = await order('evt_1');
    expect(response.status).toBe(orders);
    expect(response.headers.get('retry-after')).toBe(mode === 'busy' ? '5' : null);
    await setMode('ok');
    expect((await order('evt_1')).status).toBe(201);
  });

  it('can create an order and lose the answer', async () => {
    await setMode('losing');
    await expect(order('evt_1')).rejects.toThrow();
    await setMode('ok');
    expect((await order('evt_1')).status).toBe(200);
    expect(await summary()).toMatchObject({ duplicates: 1, eventIds: ['evt_1'] });
  });

  it('keeps shops apart', async () => {
    await setMode('down');
    const other = `${shopId}_b`;
    const response = await post(validOrder, signOrder('evt_1', validOrder, newKey, other), other);
    expect(response.status).toBe(201);
    expect(await summary()).toMatchObject({ eventIds: [] });
  });

  it('protects control with its own key', async () => {
    const body = JSON.stringify({ mode: 'down' });
    const withOrderKey = await fetch(`${baseUrl}/shops/${shopId}/mode`, {
      method: 'PUT',
      body,
      headers: { 'content-type': 'application/json', ...signOrder('control', body) },
    });
    expect(withOrderKey.status).toBe(401);
    expect((await control('PUT', 'mode', body, strangerKey)).status).toBe(401);
    expect((await fetch(`${baseUrl}/shops/${shopId}/summary`)).status).toBe(401);
    expect((await control('PUT', 'mode', '{"mode":"unknown"}')).status).toBe(422);
    expect(await summary()).toMatchObject({ mode: 'ok' });
  });

  it('does not know shops with unusual names', async () => {
    expect((await fetch(`${baseUrl}/shops/a%2Fb/health`)).status).toBe(404);
  });
});
