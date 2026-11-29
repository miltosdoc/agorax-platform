// Refuses `drizzle-kit push` against a database that already holds users.
//
// push makes the database match shared/schema.ts: it drops every index not
// declared there (that is how prod lost the anonymous-ballot double-spend
// index, see docs/incidents/2026-11-29-anonymous-ballot-duplicates.md) and
// offers to drop tables that only exist through hand-written migrations.
// It is meant for creating a FRESH database only. Existing databases get
// migrations/NNNN_*.sql applied with psql.
//
// Called synchronously from drizzle.config.ts. Exit 0 = allowed.
// Override (you are sure): ALLOW_DB_PUSH=1
import pg from 'pg';

if (process.env.ALLOW_DB_PUSH === '1') process.exit(0);

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  const { rows } = await client.query(
    "SELECT to_regclass('public.users') IS NOT NULL AS has_table",
  );
  let users = 0;
  if (rows[0].has_table) {
    const r = await client.query('SELECT count(*)::int AS n FROM users');
    users = r.rows[0].n;
  }
  if (users > 0) {
    console.error(
      `\nRefusing drizzle-kit push: this database already has ${users} users.\n` +
      'push would drop indexes and tables that exist only through migrations/.\n' +
      'Apply the new migrations/NNNN_*.sql with psql instead.\n' +
      'If you really mean it: ALLOW_DB_PUSH=1 npm run db:push\n',
    );
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error(`db-push-guard: could not check the database (${err.message}); refusing push.`);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
