import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { DatabaseConnection } from '../../src/index.ts';
import { applyMigrations, connect } from '../../src/index.ts';

const serverUrl =
  process.env['TEST_DATABASE_URL'] ?? 'postgres://rescue:rescue@127.0.0.1:5433/rescue';

async function runOnServer(statement: string): Promise<void> {
  const client = new Client({ connectionString: serverUrl, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export async function createTemporaryDatabase(): Promise<DatabaseConnection> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await runOnServer(`create database ${name}`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const connection = connect(url.toString(), 20);
  await applyMigrations(connection.database);
  return {
    database: connection.database,
    close: async () => {
      await connection.close();
      await runOnServer(`drop database ${name}`);
    },
  };
}
