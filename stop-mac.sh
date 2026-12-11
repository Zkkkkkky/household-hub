#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
cd "$project_root"

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' '此脚本适用于 macOS。' >&2
    exit 1
fi

status=0
sh web/dashboard.sh stop || status=1
colima stop household || status=1

if [ "$status" -eq 0 ]; then
    printf '%s\n' '家庭管家和 household Colima 已停止。'
fi
exit "$status"
