import 'reflect-metadata';
import {
  BullQueue,
  connect,
  PostgresDeliveryState,
  PostgresDestinationOverview,
  PostgresPayloadStore,
} from '@webhook-rescue/adapters-local';
import { decodeSecrets } from '@webhook-rescue/core';
import { z } from 'zod';
import { createApplication } from './application.ts';

const environment = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    WEBHOOK_MASTER_KEYS: z.string().min(1),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  })
  .parse(process.env);

const connection = connect(environment.DATABASE_URL);
const queue = new BullQueue({ url: environment.REDIS_URL });

const application = await createApplication({
  masterKeys: decodeSecrets(environment.WEBHOOK_MASTER_KEYS),
  payloads: new PostgresPayloadStore(connection.database),
  state: new PostgresDeliveryState(connection.database),
  overview: new PostgresDestinationOverview(connection.database),
  queue,
  whenQueueFails: 'accept',
  now: Date.now,
});

const shutDown = async () => {
  await application.close();
  await queue.close();
  await connection.close();
};

process.once('SIGINT', () => void shutDown());
process.once('SIGTERM', () => void shutDown());

await application.listen({ host: environment.HOST, port: environment.PORT });
