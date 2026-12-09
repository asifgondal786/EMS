#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL must be set in the environment." >&2
  exit 1
fi

if [[ -n "${BACKUP_DIR:-}" ]]; then
  backup_dir=$BACKUP_DIR
else
  backup_dir="${HOME:?HOME must be set to choose the default backup location}/.local/share/ems/postgres-backups"
fi

keep_count=${BACKUP_KEEP_COUNT:-14}
if [[ ! "$keep_count" =~ ^[1-9][0-9]*$ ]]; then
  echo "BACKUP_KEEP_COUNT must be a positive integer." >&2
  exit 1
fi
if ! command -v pg_dump >/dev/null 2>&1; then
  echo "pg_dump was not found on PATH." >&2
  exit 1
fi

mkdir -p -- "$backup_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
dump_file="$backup_dir/ems-postgres-$stamp.dump"
if [[ -e "$dump_file" ]]; then
  echo "A backup with this timestamp already exists; retry after the next second." >&2
  exit 1
fi

if ! pg_dump --format=custom --no-owner --no-privileges --file="$dump_file" --dbname="$DATABASE_URL"; then
  rm -f -- "$dump_file"
  echo "pg_dump failed; partial output was removed." >&2
  exit 1
fi
if [[ ! -s "$dump_file" ]]; then
  rm -f -- "$dump_file"
  echo "pg_dump produced a missing or empty file." >&2
  exit 1
fi

shopt -s nullglob
dumps=("$backup_dir"/ems-postgres-*.dump)
for ((index = 0; index < ${#dumps[@]} - keep_count; index++)); do
  rm -- "${dumps[$index]}"
done

printf 'PostgreSQL backup created: %s\n' "$dump_file"
