import { decodeSecrets } from '@webhook-rescue/core';
import { z } from 'zod';
import { createShopServer } from './server.ts';
import { ShopStore } from './store.ts';

const environment = z
  .object({
    SHOP_DATABASE_URL: z.string().min(1),
    WEBHOOK_MASTER_KEYS: z.string().min(1),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3002),
  })
  .parse(process.env);

const store = new ShopStore(environment.SHOP_DATABASE_URL);
await store.migrate();

const server = createShopServer({
  store,
  masterKeys: decodeSecrets(environment.WEBHOOK_MASTER_KEYS),
  logger: true,
});

const shutDown = async () => {
  await server.close();
  await store.close();
};

process.once('SIGINT', () => void shutDown());
process.once('SIGTERM', () => void shutDown());

await server.listen({ host: environment.HOST, port: environment.PORT });
