#!/usr/bin/env bash
# Installed in /opt/anwen/java. Inspect only the addresses of shared services.
set -euo pipefail
cd /opt/anwen/java
: "${JAVA_IMAGE:?Set JAVA_IMAGE to an existing Java 21 image}"
mysql_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "miniwms_database").IPAddress}}' miniwms-mysql-1)
redis_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "miniwms_cache").IPAddress}}' miniwms-redis-1)
test -n "$mysql_ip" && test -n "$redis_ip" || exit 1
args=()
instance=anwen-java
if [[ $# == 1 && $1 == import ]]; then
    test -f "$PWD/snapshot.sqlite"
    instance=anwen-import
    args=(--env-file /etc/anwen/migration.env -v "$PWD/snapshot.sqlite:/import/snapshot.sqlite:ro" -e SQLITE_IMPORT=/import/snapshot.sqlite -e ANWEN_JOBS=false)
elif [[ $# == 1 && $1 =~ ^(sample|archive|ocr)$ ]]; then
    instance=anwen-check
    args=(-e ANWEN_CHECK="$1" -e ANWEN_JOBS=false)
    if [[ $1 != archive ]]; then
        test -f "$PWD/share-card.jpg"
        args+=(-v "$PWD/share-card.jpg:/app/share-card.jpg:ro")
    fi
elif [[ $# != 0 ]]; then
    exit 2
fi
exec docker run --rm --name "$instance" --pull never --network host --read-only \
    --user "$(id -u anwen):$(id -g anwen)" --cap-drop ALL --security-opt no-new-privileges \
    --memory 640m --memory-swap 640m --pids-limit 150 --tmpfs /tmp:rw,nosuid,nodev,exec,size=64m \
    --env-file /etc/anwen/archive.env --env-file /etc/anwen/database.env \
    -e MYSQL_HOST="$mysql_ip" -e REDIS_HOST="$redis_ip" \
    -v "$PWD/health.jar:/app/health.jar:ro" "${args[@]}" \
    --entrypoint java "$JAVA_IMAGE" -XX:ActiveProcessorCount=2 -XX:+ExitOnOutOfMemoryError \
    -Xms64m -Xmx320m -XX:MaxDirectMemorySize=64m -jar /app/health.jar
