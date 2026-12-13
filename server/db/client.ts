import pg, { type Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { AppError } from '../security/errors.js';

let sharedPool: Pool | null = null;
let sharedPoolUrl: string | null = null;

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new AppError(503, 'Database is not configured on the server.', 'DB_NOT_CONFIGURED');
  }
  return url;
}

/**
 * Returns a shared pg.Pool configured for Neon PostgreSQL over TLS.
 * Using pg.Pool enables true ACID transactions (BEGIN/COMMIT/ROLLBACK)
 * and avoids Node HTTP fetch issues on Windows/serverless cold starts.
 */
export function getDbPool(): Pool {
  const url = getDatabaseUrl();
  if (sharedPool && sharedPoolUrl === url) {
    return sharedPool;
  }

  const needsSsl = /sslmode=require|neon\.tech/i.test(url);
  sharedPool = new pg.Pool({
    connectionString: url,
    max: 5,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 10_000,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  sharedPoolUrl = url;
  return sharedPool;
}

export async function dbQuery<T extends QueryResultRow = Record<string, unknown>>(
  text: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  const pool = getDbPool();
  return pool.query<T>(text, params);
}

/**
 * Executes a callback inside an explicit PostgreSQL transaction (BEGIN ... COMMIT),
 * rolling back automatically if any statement throws.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error so original error propagates
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closeDbPool(): Promise<void> {
  if (sharedPool) {
    const pool = sharedPool;
    sharedPool = null;
    sharedPoolUrl = null;
    await pool.end();
  }
}
