#!/usr/bin/env bash
# Runs every minute from cron:
#  1) health check — if هون stops answering 3 minutes in a row, restart it and leave a note the app reports to the owner's phone
#  2) when GitHub has new commits, pull them and rebuild the app.
set -uo pipefail
SRC=/opt/free-to-talk
DATA=/opt/freetotalk-data
NAME=free-to-talk
FAILS=/tmp/$NAME.fails

PORT=$(cat "$DATA/port" 2>/dev/null || echo 8090)
if docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  if curl -fsS -m 8 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    rm -f "$FAILS"
  else
    n=$(( $(cat "$FAILS" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAILS"
    if [ "$n" -ge 3 ]; then
      echo "$(date -Is) health check failed $n times — restarting"
      echo "$(date '+%Y-%m-%d %H:%M') ما كان يرد ${n} دقايق، انعمله إعادة تشغيل" > "$DATA/incident.txt"; chown 1000:1000 "$DATA/incident.txt" 2>/dev/null || true
      docker restart "$NAME" >/dev/null 2>&1 || bash "$SRC/deploy/run.sh"
      rm -f "$FAILS"
    fi
  fi
elif [ -d "$SRC/.git" ] && [ -s "$DATA/port" ]; then
  echo "$(date -Is) container missing — starting it"
  echo "$(date '+%Y-%m-%d %H:%M') التطبيق كان طافي، انعمله تشغيل" > "$DATA/incident.txt"
  bash "$SRC/deploy/run.sh"
fi

set -e
cd "$SRC"
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && exit 0
git reset -q --hard origin/main
echo "$(date -Is) deploying $(git rev-parse --short HEAD)"
bash "$SRC/deploy/run.sh"
rm -f "$FAILS"
echo "$(date -Is) done"
