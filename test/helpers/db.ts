import type { Pool } from "pg";
import { createPool } from "../../src/db/client";

export const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? "postgres://feedback:feedback@localhost:5432/feedback_test";

export function createTestPool(): Pool {
  return createPool(testDatabaseUrl);
}

export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE feedback");
}
