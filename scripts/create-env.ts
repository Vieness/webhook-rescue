import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

if (!existsSync('.env')) {
  const key = `whsec_${randomBytes(32).toString('base64')}`;
  writeFileSync('.env', `WEBHOOK_MASTER_KEYS=${key}\n`, { flag: 'wx', mode: 0o600 });
  console.log('Created .env with a new local key');
}
