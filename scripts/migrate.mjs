import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  const db = drizzle(client);
  const config = { migrationsFolder: "db/migrations" };
  const migrations = readMigrationFiles(config);
  // PostgreSQL requires a commit before later migrations use new enum values.
  let start = 0;
  for (const [index, migration] of migrations.entries()) {
    if (index === migrations.length - 1 || migration.sql.some(sql => /ALTER TYPE .* ADD VALUE/i.test(sql))) {
      const batch = migrations.slice(start, index + 1);
      await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tape:migrate'))`);
        await tx.dialect.migrate(batch, tx.session, config);
      });
      start = index + 1;
    }
  }
} finally {
  await client.end();
}
