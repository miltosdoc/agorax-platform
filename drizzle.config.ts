import { defineConfig } from "drizzle-kit";
import { execFileSync } from "node:child_process";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

// `push` is for creating a fresh database only — on an existing one it drops
// every index and table not declared in shared/schema.ts. Refuse it when the
// database already has users (override: ALLOW_DB_PUSH=1). See
// scripts/db-push-guard.mjs.
if (process.argv.includes("push")) {
  try {
    execFileSync(process.execPath, ["scripts/db-push-guard.mjs"], { stdio: "inherit", env: process.env });
  } catch {
    process.exit(1);
  }
}

export default defineConfig({
  out: "./migrations",
  schema: "./shared/schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
  tablesFilter: ["!session", "!user_sessions"], // user_sessions is owned by connect-pg-simple
});
