import pg from 'pg';
import { config } from './config.js';

// BIGINT and NUMERIC arrive as strings by default. Every amount here is far below 2^53
// minor units, so plain numbers are exact and keep the JSON simple.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });

export type Db = pg.PoolClient | pg.Pool;

/** Runs `fn` in one database transaction; rolls back if it throws. */
export async function withTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
