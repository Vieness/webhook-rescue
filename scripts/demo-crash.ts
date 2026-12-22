import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDemoClient, createEventId, waitFor } from './client.ts';

const compose = (...command: string[]) =>
  execFileSync('docker', ['compose', '--profile', 'app', ...command], { stdio: 'pipe' });

const lostAnswer = createDemoClient();
const lostAnswerId = createEventId();
await lostAnswer.setShopMode('losing');
assert.equal(await lostAnswer.sendOrder(lostAnswerId), 200);
await waitFor('The shop created an order, but its answer was lost', async () => {
  const { messages } = await lostAnswer.readDestination();
  return messages['retrying'] === 1;
});
assert.deepEqual((await lostAnswer.readShop()).eventIds, [lostAnswerId]);
await lostAnswer.setShopMode('ok');
await waitFor('The order was sent again and is delivered', async () => {
  const { messages } = await lostAnswer.readDestination();
  return messages['delivered'] === 1;
});
assert.deepEqual(await lostAnswer.readShop(), {
  mode: 'ok',
  eventIds: [lostAnswerId],
  duplicates: 1,
});
console.log('The shop has one order and recognised one duplicate');

const crash = createDemoClient();
const crashId = createEventId();
await crash.setShopMode('ok');
compose('pause', 'shop');
try {
  assert.equal(await crash.sendOrder(crashId), 200);
  await waitFor('The worker is sending the next order', async () => {
    const { messages } = await crash.readDestination();
    return messages['delivering'] === 1;
  });
  await sleep(1_000);
  compose('kill', 'worker');
  console.log('The worker was killed in the middle of the request');
} finally {
  compose('unpause', 'shop');
  compose('start', 'worker');
}
assert.equal((await crash.readDestination()).messages['delivering'], 1);
await waitFor(
  'The restarted worker found the abandoned order and delivered it',
  async () => (await crash.readDestination()).messages['delivered'] === 1,
  150_000,
);
const shop = await crash.readShop();
assert.deepEqual(shop.eventIds, [crashId]);
console.log(`The shop has one order, duplicates it recognised: ${String(shop.duplicates)}`);
