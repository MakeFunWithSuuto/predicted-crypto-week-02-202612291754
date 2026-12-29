#!/usr/bin/env bash
# Supervisor loop for Silverpine Crypto Desk (predicted-crypto-week-02).
# Launch detached: setsid -f ./run.sh
set -u
cd "$(dirname "$0")"
mkdir -p ../.race
exec 9>../.race/lock
flock -n 9 || { echo "Silverpine Crypto Desk is already running" >&2; exit 1; }
until node bot.mjs >>../.race/console.log 2>&1; do
  sleep 15
done
