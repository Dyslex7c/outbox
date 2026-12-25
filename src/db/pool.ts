import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { getEnvInt, loadDotEnv } from "./env";

const globalForPg = globalThis as typeof globalThis & {
  __outboxPgPool?: Pool;
};

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export function createPool(connectionString?: string, max?: number): Pool {
  loadDotEnv();
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  return new Pool({
    connectionString: url,
    max: max ?? getEnvInt("DB_POOL_MAX", 5, 1),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function getPool(): Pool {
  if (!globalForPg.__outboxPgPool) {
    globalForPg.__outboxPgPool = createPool();
  }
  return globalForPg.__outboxPgPool;
}

export async function closePool(): Promise<void> {
  if (globalForPg.__outboxPgPool) {
    const pool = globalForPg.__outboxPgPool;
    globalForPg.__outboxPgPool = undefined;
    await pool.end();
  }
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  pool: Pool = getPool(),
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
