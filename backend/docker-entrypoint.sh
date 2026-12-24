#!/bin/sh
set -e
# Wolumen ./backup_data bywa utworzony przez roota — oddaj go użytkownikowi node.
if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/backups
  chown -R node:node /app/backups 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
