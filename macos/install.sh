#!/bin/bash
set -eu
umask 077
cd "$(dirname "$0")/.."
app="$HOME/Applications/cut.app"
runtime="$HOME/Library/Application Support/cut/runtime"
config="$HOME/.config/cut/bridge.json"
version=$(node -p 'require("./package.json").version')
if pgrep -x cut >/dev/null; then
  echo 'Quit cut from its menu bar item before updating.' >&2
  exit 1
fi
mkdir -p "$HOME/Applications" "$(dirname "$runtime")" "$HOME/.config/cut"
if [ ! -e "$config" ]; then
  port="${CUT_PORT:-38765}"
  printf '{"port":%s,"key":"%s"}\n' "$port" "$(openssl rand -hex 32)" > "$config"
fi
port=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).port)" "$config")
stage=$(mktemp -d "$(dirname "$runtime")/install.XXXXXXXX")
mkdir -p "$stage/cut.app/Contents/MacOS" "$stage/runtime"
cp server.mjs teleagent.mjs openai.mjs prompt.mjs quota.mjs store.mjs package.json "$stage/runtime/"
cp -R node_modules "$stage/runtime/"
ln -s "$(node -p 'process.execPath')" "$stage/runtime/node"
# Relative output path keeps LC_UUID and ad-hoc CDHash stable across runtime-only updates.
root=$(pwd -P)
(cd "$stage" && clang -fobjc-arc -framework Cocoa "$root/macos/cut.m" -o cut.app/Contents/MacOS/cut)
cat > "$stage/cut.app/Contents/Info.plist" <<EOF
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.cut.gateway</string>
<key>CFBundleName</key><string>cut</string>
<key>CFBundleExecutable</key><string>cut</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSUIElement</key><true/>
</dict></plist>
EOF
codesign --force --sign - "$stage/cut.app"
codesign --verify --strict "$stage/cut.app"
for _ in $(seq 1 20); do
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || break
  sleep 0.5
done
if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $port is occupied. Stop the existing cut gateway first." >&2
  rm -rf "$stage"
  exit 1
fi
if [ -d "$runtime" ]; then mv "$runtime" "$stage/previous"; fi
mv "$stage/runtime" "$runtime"
if ! diff -qr "$stage/cut.app" "$app" >/dev/null 2>&1; then
  if [ -d "$app" ]; then mv "$app" "$stage/previous.app"; fi
  mv "$stage/cut.app" "$app"
fi
rm -rf "$stage"
open -g "$app"
for _ in $(seq 1 20); do
  if pgrep -x cut >/dev/null && lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    exit 0
  fi
  sleep 0.5
done
echo "cut.app did not start listening on port $port." >&2
exit 1
