# Database Migration Strategy

## Overview

AgoraX uses Drizzle ORM with PostgreSQL. **Existing databases (production)
are changed only by hand-written SQL files in `migrations/`, applied with
`psql`.** There is no drizzle migration journal past `0010`, so
`drizzle-kit migrate` does not track the later files.

> **Never run `drizzle-kit push` against a database that has data.** push
> makes the database match `shared/schema.ts`: it silently drops every index
> not declared there and offers to drop tables that exist only through
> `migrations/`. That is how prod lost the anonymous-ballot double-spend index
> and 25 others (docs/incidents/2026-11-29-anonymous-ballot-duplicates.md,
> `migrations/0071`, `0072`). `drizzle.config.ts` now refuses push when the
> database already has users (override: `ALLOW_DB_PUSH=1`).

## Migration Workflow

### Fresh database (dev, CI)

```bash
createdb agorax
npm run db:push        # creates the tables declared in shared/schema.ts
```

### Existing database (production)

1. **Write** `migrations/NNNN_short_name.sql` (next free number), idempotent
   where possible (`IF NOT EXISTS`). Wrap it in `BEGIN; … COMMIT;` unless it
   uses `CREATE INDEX CONCURRENTLY`, which cannot run in a transaction.
2. **Mirror the change in `shared/schema.ts`** — tables, columns *and*
   indexes — so the schema file stays a true description of the database.
3. **Apply**:
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f migrations/NNNN_short_name.sql
   # CONCURRENTLY migrations: drop -1, then check no index is INVALID
   ```
4. **Deploy** the code (`npm run build`, restart the service).

## Migration Safety

### Backward Compatibility

- **Never drop columns** without deprecation period
- **Never rename tables** without alias creation
- **Always add NOT NULL columns** with default values
- **Use two-phase migrations** for breaking changes:
  1. Add new column, backfill data
  2. Remove old column in subsequent migration

### Rollback Strategy

- **Keep last 3 migration versions** for rollback capability
- **Test migrations** against production snapshot before deploying
- **Use transactions** for all migrations (Drizzle default)

## Migration Commands

```bash
# Apply one migration to an existing database
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f migrations/NNNN_short_name.sql

# Create the schema on an EMPTY database (refused if the DB has users)
npm run db:push

# Compare shared/schema.ts with a database without changing it
npx drizzle-kit check
```

## CI/CD Integration

CI (`.github/workflows/ci.yml`) runs `npx drizzle-kit push` against its own
empty service database; the guard allows that. Production deploys do not
apply migrations automatically.

## Monitoring

- **Migration duration** logged in application startup
- **Schema version** tracked in `drizzle_migrations` table
- **Health check** verifies schema compatibility

## Best Practices

1. **One migration per change** — keep migrations atomic
2. **Name migrations descriptively** — `add_user_location_column.sql`
3. **Test migrations** against empty and populated databases
4. **Review migration SQL** before merging
5. **Document breaking changes** in release notes

## Keeping shared/schema.ts true (2026-11-29)

`shared/schema.ts` now declares every table, column, index, foreign key and
CHECK constraint in prod (except `user_sessions`, owned by connect-pg-simple
and excluded in `drizzle.config.ts`). It was checked by introspecting prod
with `drizzle-kit pull` into a scratch folder and comparing structurally.
When you add a migration, mirror it here in the same commit. Known
drizzle-kit 0.30 noise when comparing against Postgres 18: named NOT NULL
constraints show up as `*_not_null` CHECKs, and expression indexes such as
`lower(name)` don't round-trip through pull.
