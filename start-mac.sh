#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
cd "$project_root"

if [ "$(uname -s)" != Darwin ]; then
    printf '%s\n' '此脚本适用于 macOS。' >&2
    exit 1
fi

runtime_mode=$(sh web/dashboard.sh mode)
ha_url=http://127.0.0.1:8123/

start_household_assistant() {
    for dependency in colima docker; do
        if ! command -v "$dependency" >/dev/null 2>&1; then
            printf '缺少 %s，请检查家庭管家的 Mac 运行环境。\n' "$dependency" >&2
            return 1
        fi
    done
    node home-assistant/sync-components.mjs || return 1
    sh resume.sh || return 1
    attempt=0
    until curl --noproxy '*' -fsS --max-time 2 -o /dev/null "$ha_url" 2>/dev/null; do
        attempt=$((attempt + 1))
        if [ "$attempt" -ge 30 ]; then
            printf 'Home Assistant 尚未就绪，请查看 household-home-assistant 容器日志。\n' >&2
            return 1
        fi
        sleep 1
    done
    printf 'Home Assistant %s\n' "$ha_url"
}

if [ "$runtime_mode" = hybrid ]; then
    sh web/dashboard.sh start
    if ! start_household_assistant; then
        printf '管家看板已启动。Home Assistant 暂不可用，依赖它的设备功能已暂停。\n' >&2
    fi
else
    start_household_assistant
    sh web/dashboard.sh start
fi
