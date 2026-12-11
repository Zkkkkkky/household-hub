#!/bin/sh
set -eu

config="$(dirname "$0")/runtime/onvif-camera"
[ -f "$config" ] || exit 0

if ! camera=$(awk -F . '
    NR == 1 {
        if (NF != 4) exit 1
        for (i = 1; i <= NF; i++)
            if ($i !~ /^(0|[1-9][0-9]?[0-9]?)$/ || $i + 0 > 255) exit 1
        address = $0
        next
    }
    NR == 2 || NR == 3 {
        if ($0 !~ /^[1-9][0-9]*$/ || $0 + 0 > 65535) exit 1
        ports[NR] = $0
        next
    }
    { exit 1 }
    END {
        if (NR != 3 || !ports[3]) exit 1
        print address, ports[2], ports[3]
    }
' "$config"); then
    printf '%s\n' 'runtime/onvif-camera 需要三行，依次填写摄像头 IPv4 地址、ONVIF 端口和 RTSP 端口。' >&2
    exit 1
fi
read -r camera_ip onvif_port rtsp_port <<EOF
$camera
EOF

bridge=$(docker --context colima-household inspect --format \
    '{{with index .NetworkSettings.Networks "bridge"}}{{.IPAddress}} {{.Gateway}}{{end}}' \
    household-home-assistant)
read -r container_ip bridge_ip <<EOF
$bridge
EOF
case "$container_ip:$bridge_ip" in
    :*|*:|*[!0-9.:]*)
        printf '%s\n' '无法读取 Home Assistant 的 Docker 网桥地址。' >&2
        exit 1
        ;;
esac

ensure_forward() {
    if ! colima --profile household ssh -- ss -nlt | grep -Fq "127.0.0.1:$1 "; then
        /usr/bin/ssh -F "$HOME/.colima/_lima/colima-household/ssh.config" \
            -o ExitOnForwardFailure=yes -O forward \
            -R "127.0.0.1:$1:$camera_ip:$2" lima-colima-household
    fi
}

ensure_forward 21065 "$onvif_port"
ensure_forward 21554 "$rtsp_port"

# ONVIF returns the camera's own RTSP address, so retain that address in Home Assistant.
colima --profile household ssh -- sudo -n flock /run/lock/household-kudouding sh -s -- \
    "$container_ip" "$bridge_ip" "$camera_ip" "$onvif_port" "$rtsp_port" <<'EOF'
set -eu
container_ip=$1
bridge_ip=$2
camera_ip=$3

ensure_camera_port() {
    unit_name=$1
    camera_port=$2
    loopback_port=$3
    bridge_port=$4
    if ! systemctl is-active --quiet "$unit_name.socket"; then
        systemd-run --unit="$unit_name" \
            --socket-property="ListenStream=$bridge_ip:$bridge_port" \
            --socket-property=BindToDevice=docker0 \
            /usr/lib/systemd/systemd-socket-proxyd "127.0.0.1:$loopback_port"
    fi

    set -- -i docker0 -s "$container_ip/32" -d "$camera_ip/32" -p tcp \
        --dport "$camera_port" -m comment --comment household-kudouding \
        -j DNAT --to-destination "$bridge_ip:$bridge_port"
    if ! iptables -w -t nat -C PREROUTING "$@" 2>/dev/null; then
        iptables -w -t nat -I PREROUTING 1 "$@"
    fi
}

ensure_camera_port household-kudouding-onvif "$4" 21065 21066
ensure_camera_port household-kudouding-rtsp "$5" 21554 21555
EOF
