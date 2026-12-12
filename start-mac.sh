#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
cd "$project_root"

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' '此脚本适用于 macOS。' >&2
    exit 1
fi

for dependency in colima docker node; do
    if ! command -v "$dependency" >/dev/null 2>&1; then
        printf '缺少 %s，请先准备家庭管家的 Mac 运行环境。\n' "$dependency" >&2
        exit 1
    fi
done

node home-assistant/sync-components.mjs
sh resume.sh
ha_url=http://127.0.0.1:8123/
attempt=0
until curl --noproxy '*' -fsS --max-time 2 -o /dev/null "$ha_url" 2>/dev/null; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 30 ]; then
        printf 'Home Assistant 尚未就绪，请查看 household-home-assistant 容器日志。\n' >&2
        exit 1
    fi
    sleep 1
done

sh web/dashboard.sh start
printf 'Home Assistant %s\n' "$ha_url"
