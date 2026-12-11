#!/bin/sh
set -eu

colima start household --activate=false --ssh-config=false

if ! colima --profile household ssh -- sh -c 'ss -nlt | grep -q "127.0.0.1:17891"'; then
    /usr/bin/ssh -F "$HOME/.colima/_lima/colima-household/ssh.config" \
        -o ExitOnForwardFailure=yes -O forward \
        -R 127.0.0.1:17891:127.0.0.1:7890 lima-colima-household
fi

if ! colima --profile household ssh -- systemctl is-active --quiet household-xiaomi-proxy.socket; then
    colima --profile household ssh -- sudo systemd-run \
        --unit=household-xiaomi-proxy \
        --socket-property=ListenStream=172.17.0.1:17892 \
        /usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:17891
fi

docker --context colima-household start household-home-assistant

if ! sh "$(dirname "$0")/resume-onvif-camera.sh"; then
    printf '%s\n' '酷豆丁摄像头转发恢复失败，Home Assistant 已启动。' >&2
fi
