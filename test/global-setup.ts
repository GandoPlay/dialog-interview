import { runMigrations } from "../src/db/migrate";
import { testDatabaseUrl } from "./helpers/db";

export default async function setup(): Promise<void> {
  await runMigrations(testDatabaseUrl);
}
