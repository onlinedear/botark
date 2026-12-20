#!/bin/sh
# Build the Link iOS app and publish it for over-the-air install from
# https://link.cn.com/ios/<slug>/ (open on the iPhone in Safari, tap Install).
#
# The build is development-signed, so only devices registered in the team's
# provisioning profile can install it; the slug only keeps the page unlisted.
#
# Usage: LINK_IOS_TEAM=<team id> website/ios-ota.sh
#   LINK_OTA_SLUG   reuse a slug (default: the last one in website/.ota-slug, else a new one)
#   LINK_SSH_HOST   ssh alias of the web server (default steven-vps)
set -eu

TEAM="${LINK_IOS_TEAM:?set LINK_IOS_TEAM to the signing team id (kept out of the repo)}"
HOST_ALIAS="${LINK_SSH_HOST:-steven-vps}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SLUG_FILE="$ROOT/website/.ota-slug"
SLUG="${LINK_OTA_SLUG:-$(cat "$SLUG_FILE" 2>/dev/null || openssl rand -hex 12)}"
printf '%s\n' "$SLUG" > "$SLUG_FILE"
BASE="https://link.cn.com/ios/$SLUG"
WORK="${KIROCREW_SCRATCH:-${TMPDIR:-/tmp}}/link-ota"
REMOTE_DIR="/opt/link-ota/$SLUG"

mkdir -p "$WORK"
rm -f "$WORK"/out/*.ipa "$WORK"/out/manifest.plist 2>/dev/null || true

cd "$ROOT/ios/BotArk"
xcodebuild archive -project BotArk.xcodeproj -scheme BotArk -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$WORK/Link.xcarchive" \
  -allowProvisioningUpdates DEVELOPMENT_TEAM="$TEAM" -quiet

cat > "$WORK/export.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>debugging</string>
  <key>teamID</key><string>$TEAM</string>
  <key>signingStyle</key><string>automatic</string>
  <key>thinning</key><string>&lt;none&gt;</string>
  <key>manifest</key><dict>
    <key>appURL</key><string>$BASE/Link.ipa</string>
    <key>displayImageURL</key><string>$BASE/icon-57.png</string>
    <key>fullSizeImageURL</key><string>$BASE/icon-512.png</string>
  </dict>
</dict></plist>
EOF
xcodebuild -exportArchive -archivePath "$WORK/Link.xcarchive" -exportPath "$WORK/out" \
  -exportOptionsPlist "$WORK/export.plist" -allowProvisioningUpdates -quiet
mv "$WORK"/out/*.ipa "$WORK/out/Link.ipa"

ICON="$ROOT/ios/BotArk/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
sips -Z 57 "$ICON" --out "$WORK/out/icon-57.png" >/dev/null
sips -Z 512 "$ICON" --out "$WORK/out/icon-512.png" >/dev/null
VERSION=$(/usr/libexec/PlistBuddy -c 'Print :ApplicationProperties:CFBundleShortVersionString' "$WORK/Link.xcarchive/Info.plist")
BUILD=$(/usr/libexec/PlistBuddy -c 'Print :ApplicationProperties:CFBundleVersion' "$WORK/Link.xcarchive/Info.plist")
STAMP=$(date '+%Y-%m-%d %H:%M')

cat > "$WORK/out/index.html" <<EOF
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>安装 Link</title>
<style>
:root{color-scheme:light dark;--bg:#f6f3ee;--fg:#1d2029;--mute:#6b6f7a;--card:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#121318;--fg:#f2f0eb;--mute:#9a9ca5;--card:#1c1e25}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}
.c{width:min(88vw,360px);background:var(--card);border-radius:24px;padding:32px 24px;text-align:center;box-shadow:0 12px 40px rgba(0,0,0,.08)}
img{width:96px;height:96px;border-radius:22px}h1{font-size:22px;margin:16px 0 4px}p{color:var(--mute);font-size:14px;margin:4px 0}
a.b{display:block;margin:22px 0 10px;padding:14px;border-radius:999px;background:var(--fg);color:var(--bg);text-decoration:none;font-weight:600}
</style></head><body><div class="c">
<img src="icon-512.png" alt=""><h1>Link</h1><p>版本 ${VERSION}（${BUILD}）· ${STAMP}</p>
<a class="b" href="itms-services://?action=download-manifest&amp;url=$BASE/manifest.plist">安装到这台 iPhone</a>
<p>请用 Safari 打开。点安装后回到主屏幕等它下载完成。</p>
<p>首次安装如提示"未受信任的开发者"，到 设置 → 通用 → VPN 与设备管理 里信任开发者。</p>
<p>只有登记过的设备能安装。</p>
</div></body></html>
EOF

ssh "$HOST_ALIAS" "mkdir -p '$REMOTE_DIR'"
rsync -a --delete "$WORK/out/Link.ipa" "$WORK/out/manifest.plist" "$WORK/out/icon-57.png" "$WORK/out/icon-512.png" "$WORK/out/index.html" "$HOST_ALIAS:$REMOTE_DIR/"
ssh "$HOST_ALIAS" "chmod 755 /opt/link-ota '$REMOTE_DIR' && chmod 644 '$REMOTE_DIR'/*"
echo "Published $VERSION ($BUILD): $BASE/"
