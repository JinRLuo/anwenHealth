#!/usr/bin/env bash
# Do not print credentials, object names or SQL. Only the dump client runs in Docker.
set -euo pipefail
umask 077
cd /opt/anwen/java
source /etc/anwen/database.env
test "$MYSQL_DATABASE" = anwen_health
test "$MYSQL_USER" = anwen_health
mysql_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "miniwms_database").IPAddress}}' miniwms-mysql-1)
image=$(docker inspect -f '{{.Image}}' miniwms-mysql-1)
test -n "$mysql_ip"
export MYSQL_PWD="$MYSQL_PASSWORD"
{
   docker run --rm --pull never --read-only --network host --cap-drop ALL --security-opt no-new-privileges \
      --memory 96m --user 65534:65534 -e MYSQL_PWD --entrypoint mysqldump "$image" \
      -h "$mysql_ip" -u "$MYSQL_USER" --single-transaction --skip-lock-tables --skip-add-locks \
      --skip-triggers --hex-blob --no-tablespaces --set-gtid-purged=OFF --skip-add-drop-table \
      --skip-comments --skip-dump-date --skip-disable-keys --quick "$MYSQL_DATABASE" &&
      printf '\n-- ANWEN_DUMP_COMPLETE\n'
} | /opt/anwen/runtime/bin/node --max-old-space-size=96 --env-file=/etc/anwen/archive.env mysql-backup.cjs backup "$@"
