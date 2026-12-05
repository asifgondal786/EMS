# Supabase migration

`schema.sql` defines the initial PostgreSQL schema for a new, empty Supabase project.
It is the first migration checkpoint; the EMS server still uses SQLite until its
database calls are converted to the asynchronous PostgreSQL client.

## Connection

Use the PostgreSQL connection string from the Supabase dashboard (Settings →
Database → Connection string). Prefer the transaction pooler for hosted Node
servers that need IPv4 connectivity. Store it in a server-only `DATABASE_URL`
environment variable. Never put a database password, service-role key, or secret
key in browser code or commit it to Git.

## Apply schema

The project was confirmed empty before this schema was prepared. Once reviewed,
apply `schema.sql` from the Supabase SQL editor. Do not run the SQLite seed script
against PostgreSQL; the seed path also needs to be migrated first.

## Remaining application work

- Replace `better-sqlite3` with an asynchronous PostgreSQL pool.
- Convert route queries, placeholders, insert IDs, and multi-query transactions.
- Migrate startup, demo seed, health checks, and backup behavior.
- Verify the app against the empty Supabase project before deploying.
