import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeSecrets, deriveControlKey, deriveDestinationKey, sign } from '@webhook-rescue/core';

const receiverUrl = 'http://127.0.0.1:3001';
const shopUrl = 'http://127.0.0.1:3002';

export type ShopSummary = { mode: string; eventIds: string[]; duplicates: number };

export type DestinationSummary = {
  state: string;
  messages: Record<string, number>;
  needsAttention: { eventId: string }[];
};

export const createEventId = () => `evt_${randomUUID()}`;

export async function waitFor(
  description: string,
  isReady: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!(await isReady())) {
    assert(Date.now() - startedAt < timeoutMs, `Timed out: ${description}`);
    await sleep(100);
  }
  console.log(`${description} (${((Date.now() - startedAt) / 1_000).toFixed(1)} s)`);
}

export function createDemoClient() {
  process.loadEnvFile('.env');
  const [masterKey] = decodeSecrets(process.env['WEBHOOK_MASTER_KEYS'] ?? '');
  assert(masterKey);
  const source = `demo_${randomBytes(6).toString('hex')}`;
  const deliveryKey = deriveDestinationKey(masterKey, source);
  const controlKey = deriveControlKey(masterKey, source);
  const order = Buffer.from(JSON.stringify({ item: 'Mug', quantity: 1 }));

  const signedHeaders = (key: Uint8Array, id: string, body: Buffer) => ({
    'content-type': 'application/json',
    ...sign(key, id, body, Date.now()),
  });

  return {
    async sendOrder(eventId: string, key: Uint8Array = deliveryKey): Promise<number> {
      const response = await fetch(`${receiverUrl}/webhooks/${source}`, {
        method: 'POST',
        body: order,
        headers: signedHeaders(key, eventId, order),
      });
      return response.status;
    },
    async setShopMode(mode: string): Promise<void> {
      const body = Buffer.from(JSON.stringify({ mode }));
      const response = await fetch(`${shopUrl}/shops/${source}/mode`, {
        method: 'PUT',
        body,
        headers: signedHeaders(controlKey, 'control', body),
      });
      assert.equal(response.status, 200);
    },
    async act(action: { action: string; eventId?: string }): Promise<void> {
      const body = Buffer.from(JSON.stringify(action));
      const response = await fetch(`${receiverUrl}/destinations/${source}/actions`, {
        method: 'POST',
        body,
        headers: signedHeaders(controlKey, 'control', body),
      });
      assert.equal(response.status, 200);
    },
    async readDestination(): Promise<DestinationSummary> {
      const response = await fetch(`${receiverUrl}/destinations/${source}`, {
        headers: sign(controlKey, 'control', Buffer.alloc(0), Date.now()),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as DestinationSummary;
    },
    async readShop(): Promise<ShopSummary> {
      const response = await fetch(`${shopUrl}/shops/${source}/summary`, {
        headers: sign(controlKey, 'control', Buffer.alloc(0), Date.now()),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as ShopSummary;
    },
  };
}
