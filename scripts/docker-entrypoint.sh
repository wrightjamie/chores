#!/bin/sh
set -eu

DB_DIR="$(dirname "${DATABASE_PATH:-/data/chores.db}")"
mkdir -p "$DB_DIR"

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DB_DIR"
  exec su-exec node "$@"
fi

exec "$@"
