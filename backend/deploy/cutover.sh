#!/usr/bin/env bash
# One-time transition on aliapp. Run as a detached systemd job after verifying the snapshot and a backup.
set -euo pipefail
umask 077
cd /opt/anwen/java
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
node=/opt/anwen/runtime/bin/node
cfg=/etc/nginx/conf.d/anwen-tls.conf
env=/etc/anwen/database.env
marker=/etc/anwen/java-live
exec 9>/run/anwen-switch.lock
flock -n 9
test ! -e "$marker"
test -f snapshot.sqlite
systemctl is-active --quiet anwen.service
systemctl is-active --quiet nginx.service
grep -qx 'ANWEN_PREVIEW=true' "$env"
grep -qx 'ANWEN_JOBS=false' "$env"
grep -qx 'API_PORT=18787' "$env"
grep -qx 'UPLOAD_PORT=18788' "$env"
for port in 8787 8788; do
    test "$(grep -Fc "proxy_pass http://127.0.0.1:$port;" "$cfg")" = 1
done
"$node" snapshot.cjs compare
systemctl start anwen-backup.service
nginx -t
saved=$(mktemp -d /etc/anwen/cutover.XXXXXXXX)
cp -p "$cfg" "$saved/before.conf"
cp -p "$env" "$saved/preview.env"
sed -e 's|proxy_pass http://127.0.0.1:8787;|proxy_pass http://127.0.0.1:18787;|' \
    -e 's|proxy_pass http://127.0.0.1:8788;|proxy_pass http://127.0.0.1:18788;|' "$cfg" > "$saved/java.conf"
install -d -m 0755 /etc/systemd/system/anwen.service.d
printf '[Unit]\nConditionPathExists=!/etc/anwen/java-live\n' > /etc/systemd/system/anwen.service.d/90-anwen-java.conf
systemctl daemon-reload
handoff=0
changed=0
stopped=0
rollback() {
    local status=$?
    if [[ $handoff == 0 ]]; then
        set +e
        if [[ $changed == 1 ]]; then cp -p "$saved/before.conf" "$cfg"; fi
        if test -e "$marker"; then unlink "$marker"; fi
        if [[ $stopped == 1 ]]; then systemctl start anwen.service; fi
        systemctl disable --now anwen-java.service
        cp -p "$saved/preview.env" "$env"
        echo 'Pre-handoff abort. Node should be serving.'
        systemctl is-active anwen.service
    fi
    exit "$status"
}
trap rollback EXIT
systemctl stop anwen-java.service
sed -i -e 's/^ANWEN_JOBS=false$/ANWEN_JOBS=true/' -e 's/^ANWEN_PREVIEW=true$/ANWEN_PREVIEW=false/' "$env"
systemctl enable --now anwen-java.service
ready=0
for attempt in {1..60}; do
    if [[ $(curl --max-time 2 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18787/v1/account) = 401 ]]; then
        ready=1
        break
    fi
    sleep 1
done
test "$ready" = 1
"$node" --env-file=/etc/anwen/archive.env check-live.cjs
"$node" snapshot.cjs compare
cmp "$saved/before.conf" "$cfg"
changed=1
cp -p "$saved/before.conf" "$cfg.java-next"
cat "$saved/java.conf" > "$cfg.java-next"
mv "$cfg.java-next" "$cfg"
nginx -t
for attempt in {1..20}; do
    if [[ -z "$(ss -Htn state established '( sport = :8787 or sport = :8788 )')" ]]; then break; fi
    sleep 0.5
done
test -z "$(ss -Htn state established '( sport = :8787 or sport = :8788 )')"
date '+stop-write %F %T.%3N'
touch "$marker"
stopped=1
systemctl stop anwen.service
"$node" snapshot.cjs compare
systemctl is-active --quiet anwen-java.service
# From successful reload onward a real write may have reached MySQL. Do not auto-restore SQLite.
systemctl reload nginx
handoff=1
date '+route-live %F %T.%3N'
systemctl disable anwen.service
systemctl disable --now anwen-backup.timer
systemctl enable --now anwen-mysql-backup.timer anwen-redis-acl.timer
"$node" --env-file=/etc/anwen/archive.env check-live.cjs
echo 'Cutover completed'
