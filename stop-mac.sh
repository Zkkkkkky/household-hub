#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
cd "$project_root"

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' '此脚本适用于 macOS。' >&2
    exit 1
fi

runtime_mode=$(sh web/dashboard.sh mode)
# Leave the device service available until the dashboard releases its sessions.
sh web/dashboard.sh stop
if colima stop household; then
    printf '%s\n' '家庭管家和 household Colima 已停止。'
elif [ "$runtime_mode" = hybrid ]; then
    printf '%s\n' '管家看板已停止。未能确认 household Colima 是否已停止。' >&2
else
    exit 1
fi
