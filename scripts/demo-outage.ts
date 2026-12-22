import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDemoClient, createEventId } from './client.ts';

const client = createDemoClient();
const eventIds = Array.from({ length: 20 }, createEventId);

await client.setShopMode('down');
for (const eventId of eventIds) {
  assert.equal(await client.sendOrder(eventId), 200);
}
console.log('The shop is down, 20 orders were accepted');

await sleep(5_000);
assert.deepEqual((await client.readShop()).eventIds, []);
await client.setShopMode('ok');
console.log('The shop works again, waiting for the next check (up to two minutes)');

const repairedAt = Date.now();
let shown = 0;
while (shown < eventIds.length) {
  assert(Date.now() - repairedAt < 180_000, `Only ${String(shown)} of 20 orders were delivered`);
  await sleep(100);
  const delivered = (await client.readShop()).eventIds.length;
  if (delivered > shown) {
    shown = delivered;
    const seconds = ((Date.now() - repairedAt) / 1_000).toFixed(1);
    console.log(`${seconds} s: ${String(delivered)} of 20 orders are in the shop`);
  }
}

await sleep(1_000);
const shop = await client.readShop();
assert.deepEqual(shop.eventIds.toSorted(), eventIds.toSorted());
console.log(`All 20 orders arrived, duplicates: ${String(shop.duplicates)}`);
