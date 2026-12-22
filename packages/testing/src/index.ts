import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

const serverUrl =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://rescue:rescue@127.0.0.1:5433/rescue';

export type TemporaryDatabase = { url: string; drop: () => Promise<void> };

async function runOnServer(statement: string): Promise<void> {
  const client = new Client({ connectionString: serverUrl, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export async function createTemporaryDatabase(): Promise<TemporaryDatabase> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await runOnServer(`create database ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return { url: url.toString(), drop: () => runOnServer(`drop database ${name}`) };
}

export { createTemporaryQueue } from './queue.ts';
export type { TemporaryQueue } from './queue.ts';
