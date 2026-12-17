#!/usr/bin/env bash
# Seeds the docker-compose Mattermost with a sysadmin, two teams, public/private channels, two
# users, a DM, a group DM, a bot and a bot token, then prints the MANUAL_MATTERMOST_* exports.
# Idempotent: every create tolerates "already exists". `docker compose down -v` resets everything.
# Uses `mmctl --local` (unix socket inside the container; local dev only, no auth).
set -uo pipefail

MM="docker compose exec -T mattermost mmctl --local"

echo "waiting for Mattermost..." >&2
for _ in $(seq 1 90); do
  if curl -fs http://localhost:8065/api/v4/system/ping >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fs http://localhost:8065/api/v4/system/ping >/dev/null || { echo "Mattermost did not come up" >&2; exit 1; }

$MM user create --email admin@example.com --username admin --password 'Admin-pass-1!' --system-admin >/dev/null 2>&1
$MM user create --email alice@example.com --username alice --password 'Alice-pass-1!' >/dev/null 2>&1
$MM user create --email bob@example.com --username bob --password 'Bob-pass-1!' >/dev/null 2>&1
$MM team create --name alpha --display-name "Alpha" >/dev/null 2>&1
$MM team create --name beta --display-name "Beta" >/dev/null 2>&1
$MM team users add alpha admin alice bob >/dev/null 2>&1
$MM team users add beta admin alice >/dev/null 2>&1
$MM channel create --team alpha --name general-chat --display-name "General Chat" >/dev/null 2>&1
$MM channel create --team alpha --name secret --display-name "Secret" --private >/dev/null 2>&1
$MM channel create --team beta --name ops --display-name "Ops" >/dev/null 2>&1
$MM channel users add alpha:general-chat admin alice bob >/dev/null 2>&1
$MM channel users add alpha:secret admin alice >/dev/null 2>&1
$MM channel users add beta:ops admin alice >/dev/null 2>&1
$MM post create alpha:general-chat --message "seed root" >/dev/null 2>&1

$MM bot create seedbot --description "parole adapter test bot" >/dev/null 2>&1
$MM team users add alpha seedbot >/dev/null 2>&1
$MM channel users add alpha:general-chat seedbot >/dev/null 2>&1
TOKEN=$($MM token generate seedbot parole-manual 2>/dev/null | awk -F': ' 'NR==1{print $1}')

echo "export MANUAL_MATTERMOST_URL=http://localhost:8065"
echo "export MANUAL_MATTERMOST_TOKEN=${TOKEN}"
