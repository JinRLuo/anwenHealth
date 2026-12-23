#!/usr/bin/env bash
# Re-register only the health service's scoped user if the existing Redis container restarted.
set -euo pipefail
umask 077
source /etc/anwen/database.env
test "$REDIS_USER" = anwen_health
[[ "$REDIS_PASSWORD" =~ ^[a-f0-9]{64}$ ]]
admin() {
    docker exec -i miniwms-redis-1 sh -c 'export REDISCLI_AUTH="$(awk '"'"'$1=="requirepass"{gsub(/"/,"",$2); print $2}'"'"' /usr/local/etc/redis/redis.conf)"; exec redis-cli -e --raw "$@"' sh "$@"
}
if admin ACL USERS | grep -qx anwen_health; then
    exit 0
fi
digest=$(printf %s "$REDIS_PASSWORD" | sha256sum | cut -d' ' -f1)
printf '#%s' "$digest" | admin -x ACL SETUSER anwen_health reset on '~anwen:health:v1:session:*' +get +set +ping +hello '+client|setinfo' | grep -qx OK
echo 'anwen_health ACL registered'
