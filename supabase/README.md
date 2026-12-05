# Supabase migration

`schema.sql` defines the initial PostgreSQL schema for a new, empty Supabase project.
The EMS server defaults to the asynchronous PostgreSQL adapter. Set `DB_BACKEND=sqlite`
only for an explicit local SQLite fallback.

## Connection

Use the PostgreSQL connection string or the host, port, database, and user fields
from Supabase Dashboard → Connect. Prefer the transaction pooler for hosted Node
servers that need IPv4 connectivity. Store these in server-only `.env` fields.
Never put a database password, service-role key, or secret key in browser code or
commit it to Git.

Download the Supabase CA certificate from Database Settings → SSL Configuration
and save it as `supabase/prod-ca-2021.crt`, or set `PGSSL_CA_FILE` to its location.
The driver requires certificate and hostname verification.

## Apply schema

The project was confirmed empty before this schema was prepared. Once reviewed,
apply `schema.sql` from the Supabase SQL editor. Do not run the SQLite seed script
against PostgreSQL; the seed path also needs to be migrated first.

## Remaining application work

- Replace `better-sqlite3` with an asynchronous PostgreSQL pool.
- Convert route queries, placeholders, insert IDs, and multi-query transactions.
- Migrate startup, demo seed, health checks, and backup behavior.
- Verify the app against the empty Supabase project before deploying.
