#!/usr/bin/env bash
set -euo pipefail
cd /opt/anwen/java
grep -qx 'ANWEN_PREVIEW=true' /etc/anwen/database.env
grep -qx 'ANWEN_JOBS=false' /etc/anwen/database.env
for unit in anwen-java.service anwen-redis-acl.{timer,service} anwen-mysql-backup.{service,timer}; do
    install -m 0644 "$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl start anwen-java
for attempt in {1..70}; do
  if [[ $(curl --max-time 2 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18787/v1/account) = 401 ]]; then
    test "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18788/v1/upload)" = 401
    test "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18787/v1/login)" = 503
    test "$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18787/v1/upload)" = 404
    test "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(openssl rand -hex 32)" http://127.0.0.1:18787/v1/archive)" = 401
    systemctl is-active anwen.service anwen-java.service
    ss -lnt | grep -E ':1?878[78] '
    docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' anwen-java
    echo preview-ok
    exit 0
  fi
  sleep 1
done
exit 1
