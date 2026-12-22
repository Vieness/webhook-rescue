import assert from 'node:assert/strict';
import { createDemoClient, createEventId, waitFor } from './client.ts';

const client = createDemoClient();
const eventId = createEventId();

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
