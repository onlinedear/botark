#!/usr/bin/env bash
# Deploy the Link website to the VPS (ssh alias `steven-vps`, see ~/.ssh/config).
# Caddy serves /opt/link-site; this script only syncs files, it never touches the Caddyfile.
set -euo pipefail
cd "$(dirname "$0")"

HOST="${LINK_SITE_HOST:-steven-vps}"
DEST="/opt/link-site"

ssh "$HOST" "mkdir -p '$DEST'"
rsync -az --delete \
  --exclude deploy.sh --exclude '.DS_Store' \
  --exclude '*.sh' --exclude '.ota-slug' --exclude openclaw-vps --exclude caddy-link-site.conf \
  ./ "$HOST:$DEST/"
# Caddy runs as user `caddy`: make everything world-readable.
ssh "$HOST" "find '$DEST' -type d -exec chmod 755 {} + && find '$DEST' -type f -exec chmod 644 {} + && chown -R root:root '$DEST'"

echo "Deployed to $HOST:$DEST"
