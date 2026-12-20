#!/bin/bash
# Install (or update) the OpenClaw gateway for Link on the VPS. Run as root ON the VPS from this directory:
#   sudo bash install.sh
# Layout (everything owned by the unprivileged `openclaw` user):
#   /opt/openclaw/node         Node.js runtime (official tarball, SHA-256 checked)
#   /opt/openclaw/npm          global npm prefix with the openclaw CLI
#   /opt/openclaw/state        OPENCLAW_STATE_DIR (openclaw.json, sessions)
#   /opt/openclaw/workspace    agent workspace
#   /opt/openclaw/openclaw.env secrets: OPENCLAW_GATEWAY_TOKEN, MAGPIE_API_KEY (0600)
# The gateway listens on 127.0.0.1:18789 only; Caddy exposes it as wss://link.cn.com/openclaw.
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-v26.15.1}"
OPENCLAW_VERSION="${OPENCLAW_VERSION:-2026.12.16}"
ROOT=/opt/openclaw
HERE="$(cd "$(dirname "$0")" && pwd)"

id openclaw >/dev/null 2>&1 || useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin openclaw
install -d -o openclaw -g openclaw -m 0750 "$ROOT" "$ROOT/state" "$ROOT/workspace" "$ROOT/npm"

# Node.js
if [ "$("$ROOT/node/bin/node" --version 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  tmp="$(mktemp -d)"
  tarball="node-${NODE_VERSION}-linux-x64.tar.xz"
  curl -fsSL -o "$tmp/$tarball" "https://nodejs.org/dist/${NODE_VERSION}/${tarball}"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt"
  (cd "$tmp" && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf "$ROOT/node.new" && mkdir "$ROOT/node.new"
  tar -xJf "$tmp/$tarball" -C "$ROOT/node.new" --strip-components=1
  rm -rf "$ROOT/node" && mv "$ROOT/node.new" "$ROOT/node"
  chown -R openclaw:openclaw "$ROOT/node"
  rm -rf "$tmp"
fi

# OpenClaw CLI, installed as the openclaw user into its own prefix
runuser -u openclaw -- env HOME="$ROOT" PATH="$ROOT/node/bin:/usr/bin:/bin" \
  "$ROOT/node/bin/npm" install -g --prefix "$ROOT/npm" "openclaw@${OPENCLAW_VERSION}" --no-fund --no-audit --loglevel=error

# Config (kept if it already exists, so later edits survive an update)
if [ ! -f "$ROOT/state/openclaw.json" ]; then
  install -o openclaw -g openclaw -m 0600 "$HERE/openclaw.json" "$ROOT/state/openclaw.json"
fi

# Secrets: a fresh gateway token the first time; the magpie key copied from Hermes on this host.
if [ ! -f "$ROOT/openclaw.env" ]; then
  token="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40)"
  ref="$(awk '/^model:/{m=1;next} /^[a-z_]+:/{m=0} m && /^[[:space:]]*api_key:/{sub(/^[[:space:]]*api_key:[[:space:]]*/,""); gsub(/["\047]/,""); print; exit}' /root/.hermes/config.yaml)"
  var="${ref#\$\{}"; var="${var%\}}"
  key="$(grep -E "^${var}=" /root/.hermes/.env | head -1 | cut -d= -f2-)"
  key="${key#\"}"; key="${key%\"}"
  [ -n "$key" ] || { echo "could not read the magpie key from Hermes" >&2; exit 1; }
  umask 077
  printf 'OPENCLAW_GATEWAY_TOKEN=%s\nMAGPIE_API_KEY=%s\n' "$token" "$key" > "$ROOT/openclaw.env"
  chown openclaw:openclaw "$ROOT/openclaw.env"
  chmod 0600 "$ROOT/openclaw.env"
fi

install -m 0644 "$HERE/openclaw-gateway.service" /etc/systemd/system/openclaw-gateway.service
systemctl daemon-reload
systemctl enable openclaw-gateway >/dev/null
systemctl restart openclaw-gateway
echo "installed: node $("$ROOT/node/bin/node" --version), openclaw ${OPENCLAW_VERSION}"
