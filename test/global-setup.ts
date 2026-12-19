import pg from 'pg';
import { config } from '../src/config';
import { createPool, migrate } from '../src/db';
import { TEST_DATABASE_URL } from './harness';

/** Creates a separate database for tests, so they never touch other data. */
export default async function setup() {
  const admin = new pg.Client({ connectionString: config.databaseUrl });
  await admin.connect();
  const name = new URL(TEST_DATABASE_URL).pathname.slice(1);
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const pool = createPool(TEST_DATABASE_URL);
  await migrate(pool);
  await pool.end();
}
