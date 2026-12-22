import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';

export type TemporaryQueue = { url: string; name: string; drop: () => Promise<void> };

export function createTemporaryQueue(): TemporaryQueue {
  const url = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:6380';
  const name = `test_${randomUUID()}`;
  const drop = async () => {
    const queue = new Queue(name, { connection: { url } });
    await queue.obliterate({ force: true });
    await queue.close();
  };
  return { url, name, drop };
}
