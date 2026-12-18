#!/bin/sh
set -eu

project_root=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
cd "$project_root"

label=org.household-butler.dashboard
if ! command -v node >/dev/null 2>&1; then
    printf '%s\n' '缺少 Node.js，请检查家庭管家的运行环境。' >&2
    exit 1
fi
node_path=$(command -v node)
env_file="$project_root/runtime/dashboard.env"
if [ "${1:-start}" = mode ]; then
    mode=$("$node_path" --env-file-if-exists="$env_file" -p 'process.env.HOUSEHOLD_RUNTIME_MODE || "compat"')
    case "$mode" in
        compat|hybrid) printf '%s\n' "$mode" ;;
        *) printf '%s\n' 'HOUSEHOLD_RUNTIME_MODE 只支持 compat 和 hybrid。' >&2; exit 1 ;;
    esac
    exit 0
fi
port=$("$node_path" --env-file-if-exists="$env_file" -p 'Number(process.env.HOUSEHOLD_PAGE_PORT ?? "8765")' 2>/dev/null)
case "$port" in
    ''|*[!0-9]*) printf '%s\n' '管家端口无效。' >&2; exit 1 ;;
esac
if [ "$port" -lt 1024 ] || [ "$port" -gt 65535 ]; then
    printf '%s\n' '管家端口应为 1024 到 65535。' >&2
    exit 1
fi
url="http://127.0.0.1:$port"

healthy() {
    health=$(curl --noproxy '*' -fsS --max-time 2 "$url/api/health" 2>/dev/null) || return 1
    [ "$health" = '{"service":"household-dashboard","status":"ok"}' ]
}

check_household_job() {
    # launchctl submit uses one fixed label per user. Never remove a job
    # launched from another checkout of this project.
    if ! printf '%s\n' "$job" | grep -F -q -- "\"$project_root/web/server.mjs\""; then
        printf '%s\n' '同名看板任务无法确认归属，已保留原任务。' >&2
        exit 1
    fi
}

case "${1:-start}" in
    start)
        if job=$(launchctl list "$label" 2>/dev/null); then
            check_household_job
            if healthy; then
                printf '家庭管家已在 %s/ 运行\n' "$url"
                exit 0
            fi
            printf '家庭管家已提交，但页面尚不可用。请检查 runtime/dashboard.log。\n' >&2
            exit 1
        fi
        if healthy; then
            printf '%s\n' '当前端口已有其他看板，未启动新实例。' >&2
            exit 1
        fi
        mkdir -p runtime
        launchctl submit -l "$label" -o "$project_root/runtime/dashboard.log" \
            -e "$project_root/runtime/dashboard.log" -- "$node_path" \
            --env-file-if-exists="$env_file" "$project_root/web/server.mjs"
        for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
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
        if job=$(launchctl list "$label" 2>/dev/null); then
            check_household_job
            pid=$(printf '%s\n' "$job" | awk '$1 == "\"PID\"" && $2 == "=" {gsub(/;/, "", $3); print $3; exit}')
            launchctl remove "$label"
            case "$pid" in
                ''|*[!0-9]*) exit 0 ;;
            esac
            attempt=0
            while kill -0 "$pid" 2>/dev/null; do
                attempt=$((attempt + 1))
                if [ "$attempt" -gt 30 ]; then
                    printf '%s\n' '看板尚未停止，请核对 runtime/dashboard.log。' >&2
                    exit 1
                fi
                sleep 1
            done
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
        printf '用法: sh web/dashboard.sh [start|stop|status|mode]\n' >&2
        exit 2
        ;;
esac
