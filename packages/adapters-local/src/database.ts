import { fileURLToPath } from 'node:url';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;

export type DatabaseConnection = {
  database: Database;
  close: () => Promise<void>;
};

const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));

export function connect(connectionString: string, maxConnections = 10): DatabaseConnection {
  const pool = new Pool({ connectionString, max: maxConnections, connectionTimeoutMillis: 5_000 });
  pool.on('error', () => undefined);
  return {
    database: drizzle({ client: pool, schema, casing: 'snake_case' }),
    close: () => pool.end(),
  };
}

export async function applyMigrations(database: Database): Promise<void> {
  await migrate(database, { migrationsFolder });
}
