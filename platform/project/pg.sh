#!/bin/bash
set -eu
umask 077
cd "$(dirname "$0")"
p="$PWD/support/pg/usr"
export LC_ALL=C PATH=/usr/bin:/bin LD_LIBRARY_PATH="$p/lib/aarch64-linux-gnu" HOME="$PWD/home"
b="$p/lib/postgresql/17/bin"
case "$1" in
  init) exec "$b/initdb" -D "$PWD/db/data" -L "$p/share/postgresql/17" -U postgres --no-locale -E UTF8 --auth-local=trust --auth-host=reject ;;
  start) exec "$b/postgres" -D "$PWD/db/data" -k "$PWD/db" -h '' -p 55430 -c unix_socket_permissions=0700 -c log_min_error_statement=panic -c log_error_verbosity=terse -c log_parameter_max_length_on_error=0 ;;
  ready) exec "$b/pg_isready" -h "$PWD/db" -U postgres -d postgres -p 55430 ;;
  sql) exec "$b/psql" -XqAt --no-password -h "$PWD/db" -p 55430 -U postgres -d "${2:-r2project}" -v ON_ERROR_STOP=1 ;;
  *) exit 2;;
esac
