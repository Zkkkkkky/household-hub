#!/bin/sh
# Run on the dedicated Debian relay. Read only local state, never print endpoints.
set -eu

result=0
# Keep the former public port closed when moving the dedicated relay to 8443.
for port in 22 80 443 8443 18443; do
    if listeners=$(ss -H -lnt "sport = :$port" 2>/dev/null); then
        if [ -n "$listeners" ]; then
            state=listening
        else
            state=no-listener
        fi
    else
        state=unknown
    fi
    case "$port" in
        443|8443|18443)
            if [ "$state" != no-listener ]; then
                result=1
            fi
            ;;
    esac
    printf 'TCP %s %s\n' "$port" "$state"
done

for file in /usr/sbin/nginx /usr/lib/nginx/modules/ngx_stream_module.so; do
    if [ -r "$file" ]; then
        printf '%s present\n' "$file"
    else
        printf '%s absent-or-inaccessible\n' "$file"
        result=1
    fi
done
if [ ! -x /usr/sbin/nginx ]; then
    printf '%s\n' 'nginx executable unavailable'
    result=1
fi

printf '%s\n' 'Verify cloud firewall, SSH policy, DNS and billing separately.'
exit "$result"
