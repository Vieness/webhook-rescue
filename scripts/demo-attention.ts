import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDemoClient, createEventId } from './client.ts';

const client = createDemoClient();
const eventId = createEventId();

const waitFor = async (description: string, isReady: () => Promise<boolean>) => {
  const startedAt = Date.now();
  while (!(await isReady())) {
    assert(Date.now() - startedAt < 15_000, `Timed out: ${description}`);
    await sleep(100);
  }
  console.log(description);
};

await client.setShopMode('rejecting');
assert.equal(await client.sendOrder(eventId), 200);
await waitFor('The shop rejected the order, it needs attention', async () => {
  const { needsAttention } = await client.readDestination();
  return needsAttention.some((message) => message.eventId === eventId);
});

await client.setShopMode('ok');
await client.act({ action: 'resend', eventId });
await waitFor('The shop was fixed and the order was sent again: delivered', async () =>
  (await client.readShop()).eventIds.includes(eventId),
);

await waitFor('Nothing needs attention any more', async () => {
  const { messages } = await client.readDestination();
  return messages['needs_attention'] === 0 && messages['delivered'] === 1;
});
