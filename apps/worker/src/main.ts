import {
  BullQueue,
  connect,
  PostgresDeliveryState,
  PostgresPayloadStore,
} from '@webhook-rescue/adapters-local';
import { decodeSecrets } from '@webhook-rescue/core';
import { z } from 'zod';
import { FetchSender } from './fetch-sender.ts';
import type { LogEntry } from './worker.ts';
import { startWorker } from './worker.ts';

const environment = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    WEBHOOK_MASTER_KEYS: z.string().min(1),
    SHOP_URL: z.url({ protocol: /^https?$/ }),
    CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
  })
  .parse(process.env);

const log = (entry: LogEntry) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
};

const [signingKey] = decodeSecrets(environment.WEBHOOK_MASTER_KEYS);
if (signingKey === undefined) {
  throw new Error('WEBHOOK_MASTER_KEYS is empty');
}

const connection = connect(environment.DATABASE_URL);
const queue = new BullQueue({
  url: environment.REDIS_URL,
  onError: (error) => {
    log({ level: 'error', message: 'queue error', reason: error.message });
  },
});

const consumer = startWorker({
  signingKey,
  state: new PostgresDeliveryState(connection.database),
  payloads: new PostgresPayloadStore(connection.database),
  sender: new FetchSender(
    (destinationId) =>
      new URL(`/shops/${encodeURIComponent(destinationId)}/orders`, environment.SHOP_URL),
  ),
  queue,
  concurrency: environment.CONCURRENCY,
  now: Date.now,
  random: Math.random,
  log,
});

const shutDown = async () => {
  await consumer.close();
  await queue.close();
  await connection.close();
};

process.once('SIGINT', () => void shutDown());
process.once('SIGTERM', () => void shutDown());

log({ level: 'info', message: 'started' });
