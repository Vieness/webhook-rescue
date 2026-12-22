import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeSecrets, deriveControlKey, deriveDestinationKey, sign } from '@webhook-rescue/core';

process.loadEnvFile('.env');
const [masterKey] = decodeSecrets(process.env['WEBHOOK_MASTER_KEYS'] ?? '');
assert(masterKey);

const receiverUrl = 'http://127.0.0.1:3001';
const shopUrl = 'http://127.0.0.1:3002';
const source = `demo_${randomBytes(6).toString('hex')}`;
const eventId = `evt_${randomUUID()}`;
const forgedId = `evt_${randomUUID()}`;
const body = Buffer.from(JSON.stringify({ item: 'Mug', quantity: 1 }));

async function send(id: string, key: Uint8Array): Promise<number> {
  const response = await fetch(`${receiverUrl}/webhooks/${source}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...sign(key, id, body, Date.now()) },
  });
  return response.status;
}

async function readShop(): Promise<{ eventIds: string[]; duplicates: number }> {
  const headers = sign(
    deriveControlKey(masterKey as Buffer, source),
    'control',
    Buffer.alloc(0),
    Date.now(),
  );
  const response = await fetch(`${shopUrl}/shops/${source}/summary`, { headers });
  assert.equal(response.status, 200);
  return (await response.json()) as { eventIds: string[]; duplicates: number };
}

const key = deriveDestinationKey(masterKey, source);
const startedAt = Date.now();

assert.equal(await send(eventId, key), 200);
console.log(`Signed order    200  ${eventId}`);
assert.equal(await send(eventId, key), 200);
console.log('Same order again 200');
assert.equal(await send(forgedId, randomBytes(32)), 401);
console.log('Forged order    401');

while ((await readShop()).eventIds.length === 0) {
  assert(Date.now() - startedAt < 15_000, 'The order did not reach the shop in 15 seconds');
  await sleep(100);
}
console.log(`Shop received the order after ${String(Date.now() - startedAt)} ms`);

await sleep(1_500);
const shop = await readShop();
assert.deepEqual(shop.eventIds, [eventId]);
console.log(`Orders in the shop: 1, duplicates it had to refuse: ${String(shop.duplicates)}`);
