#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
cd "$project_root"

label=org.household-butler.dashboard
node_path=$(command -v node)
env_file="$project_root/runtime/dashboard.env"
port=$("$node_path" --env-file-if-exists="$env_file" -p 'Number(process.env.HOUSEHOLD_PAGE_PORT ?? "8765")' 2>/dev/null)
url="http://127.0.0.1:$port"

healthy() {
    health=$(curl --noproxy '*' -fsS --max-time 2 "$url/api/health" 2>/dev/null) || return 1
    [ "$health" = '{"service":"household-dashboard","status":"ok"}' ]
}

case "${1:-start}" in
    start)
        if healthy; then
            printf '家庭管家已在 %s/ 运行\n' "$url"
            exit 0
        fi
        if launchctl list "$label" >/dev/null 2>&1; then
            printf '家庭管家已提交，但页面尚不可用。请检查 runtime/dashboard.log。\n' >&2
            exit 1
        fi
        mkdir -p runtime
        launchctl submit -l "$label" -o "$project_root/runtime/dashboard.log" \
            -e "$project_root/runtime/dashboard.log" -- "$node_path" \
            --env-file-if-exists="$env_file" "$project_root/web/server.mjs"
        for attempt in 1 2 3 4 5; do
            if healthy; then
                printf '家庭管家 %s/\n' "$url"
                exit 0
            fi
            sleep 1
        done
        printf '家庭管家启动失败。请检查 runtime/dashboard.log。\n' >&2
        exit 1
        ;;
    stop)
        if launchctl list "$label" >/dev/null 2>&1; then
            launchctl remove "$label"
        fi
        ;;
    status)
        if healthy; then
            printf '家庭管家已在 %s/ 运行\n' "$url"
        else
            printf '家庭管家页面当前不可用\n' >&2
            exit 1
        fi
        ;;
    *)
        printf '用法: sh web/dashboard.sh [start|stop|status]\n' >&2
        exit 2
        ;;
esac
