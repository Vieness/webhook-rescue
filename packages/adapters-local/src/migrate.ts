import { applyMigrations, connect } from './database.ts';

const url = process.env['DATABASE_URL'];
if (!url) {
  throw new Error('DATABASE_URL is required');
}

const connection = connect(url, 1);
try {
  await applyMigrations(connection.database);
} finally {
  await connection.close();
}
