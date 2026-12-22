# Migrations

`schema.sql` always describes the whole database, so a new install only ever runs `schema.sql`
(`npm run db:remote`). This folder is for databases created by an EARLIER version of the kit.

When you change the schema:

1. Change `schema.sql` (use `CREATE ... IF NOT EXISTS` so it stays safe to re-run).
2. Add a file here named `YYYY-MM-DD-what.sql` that brings an older database up to date
   (e.g. `ALTER TABLE pv ADD COLUMN ...`, `CREATE INDEX IF NOT EXISTS ...`).
3. Add any new table or index to `TABLES` or `BROAD` in `test/queries.test.mjs`, and run `npm test`.
4. On each existing install, run the new file once:
   `npx wrangler d1 execute DB --remote --file migrations/<file>.sql`

`ALTER TABLE ... ADD COLUMN` fails if the column already exists: that error means it already ran.
