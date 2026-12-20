#!/bin/sh
# Mobile sync relay via the Link website server (https://link.cn.com).
#
# Phones that cannot reach this Mac on the LAN (Wi-Fi client isolation, a
# corporate network) reach the desktop sync server through the website host
# instead. The Mac opens an outbound SSH reverse tunnel, so nothing on the
# Mac has to accept inbound connections:
#
#   phone --TLS--> Caddy link.cn.com/api/mobile/v1/*  -> server 127.0.0.1:19480
#         --ssh -R--> Mac 127.0.0.1:19472 (Link mobile sync server)
#
# The Caddy route lives in caddy-link-site.conf. Link only advertises the relay
# in its pairing QR code when launched with LINK_MOBILE_SYNC_RELAY_URL set,
# which `start` below does.
#
# Usage: website/mobile-relay.sh start|stop|status
set -eu

HOST_ALIAS="${LINK_RELAY_SSH_HOST:-steven-vps}"
REMOTE_PORT=19480
LOCAL_PORT=19472
RELAY_URL="https://link.cn.com"
APP="/Applications/Link.app"

tunnel_pids() {
  pgrep -f "ssh -N .*-R 127.0.0.1:${REMOTE_PORT}:127.0.0.1:${LOCAL_PORT} ${HOST_ALIAS}" || true
}

case "${1:-status}" in
  start)
    if [ -z "$(tunnel_pids)" ]; then
      # autossh-like loop: reconnect after network changes or server restarts.
      nohup sh -c "while true; do ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:${REMOTE_PORT}:127.0.0.1:${LOCAL_PORT} ${HOST_ALIAS}; sleep 5; done" >/dev/null 2>&1 &
      echo "tunnel loop started"
    else
      echo "tunnel already running"
    fi
    if ! pgrep -x Link >/dev/null; then
      open -a "$APP" --env "LINK_MOBILE_SYNC_RELAY_URL=${RELAY_URL}"
      echo "Link launched with relay ${RELAY_URL}"
    else
      echo "Link is already running; quit and rerun to (re)advertise the relay"
    fi
    ;;
  stop)
    pkill -f "while true; do ssh -N .*-R 127.0.0.1:${REMOTE_PORT}" || true
    pkill -f "ssh -N .*-R 127.0.0.1:${REMOTE_PORT}:127.0.0.1:${LOCAL_PORT}" || true
    echo "tunnel stopped"
    ;;
  status)
    if [ -n "$(tunnel_pids)" ]; then echo "tunnel: up"; else echo "tunnel: down"; fi
    ;;
  *)
    echo "usage: $0 start|stop|status" >&2
    exit 2
    ;;
esac
