import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDemoClient, createEventId } from './client.ts';

const client = createDemoClient();
const eventId = createEventId();
const startedAt = Date.now();

assert.equal(await client.sendOrder(eventId), 200);
console.log(`Signed order    200  ${eventId}`);
assert.equal(await client.sendOrder(eventId), 200);
console.log('Same order again 200');
assert.equal(await client.sendOrder(createEventId(), randomBytes(32)), 401);
console.log('Forged order    401');

while ((await client.readShop()).eventIds.length === 0) {
  assert(Date.now() - startedAt < 15_000, 'The order did not reach the shop in 15 seconds');
  await sleep(100);
}
console.log(`Shop received the order after ${String(Date.now() - startedAt)} ms`);

await sleep(1_500);
const shop = await client.readShop();
assert.deepEqual(shop.eventIds, [eventId]);
console.log(`Orders in the shop: 1, duplicates it had to refuse: ${String(shop.duplicates)}`);
