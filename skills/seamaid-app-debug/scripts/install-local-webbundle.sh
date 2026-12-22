#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="${PROJECT_ROOT:-$PWD}"
DIST="${DIST:-$PROJECT_ROOT/static-export/dist}"
ADB="${ADB:-adb}"
PACKAGE="${PACKAGE:-com.game6x.app.google}"
ACTIVITY="${ACTIVITY:-org.kassadin.group.MainActivity}"
NAMESPACE="${NAMESPACE:-ksante-web-static}"

BUNDLE_ROOT="files/web-bundles/$NAMESPACE"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/seamaid-app-debug.XXXXXX")"
REMOTE_ARCHIVE="seamaid-app-debug-$$.tar"

adb_shell() {
  "$ADB" shell "$@"
}

cleanup() {
  adb_shell rm -f "/data/local/tmp/$REMOTE_ARCHIVE" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}

trap cleanup EXIT

test -f "$DIST/index.html" || { echo "缺少 $DIST/index.html" >&2; exit 1; }
test -f "$DIST/index.txt" || { echo "缺少 $DIST/index.txt" >&2; exit 1; }
test -f "$DIST/manifest.txt" || { echo "缺少 $DIST/manifest.txt" >&2; exit 1; }

"$ADB" get-state >/dev/null
adb_shell run-as "$PACKAGE" true

ACTIVE="$(adb_shell run-as "$PACKAGE" cat "$BUNDLE_ROOT/active" 2>/dev/null | tr -d '\r')"
test -n "$ACTIVE" || { echo "App 没有可用的 active 版本" >&2; exit 1; }
VERSION_KEY="$(printf '%s' "$ACTIVE" | shasum -a 256 | awk '{print $1}')"

VERSION_ROOT="$WORK/version"
mkdir -p "$VERSION_ROOT/resources"
cp -R "$DIST"/. "$VERSION_ROOT/resources"/

tar -C "$VERSION_ROOT" -cf "$WORK/bundle.tar" resources
"$ADB" push "$WORK/bundle.tar" "/data/local/tmp/$REMOTE_ARCHIVE" >/dev/null

adb_shell am force-stop "$PACKAGE"
adb_shell run-as "$PACKAGE" rm -rf "$BUNDLE_ROOT/versions/$VERSION_KEY/resources"
adb_shell run-as "$PACKAGE" tar -xf \
  "/data/local/tmp/$REMOTE_ARCHIVE" \
  -C "$BUNDLE_ROOT/versions/$VERSION_KEY"
adb_shell am start -n "$PACKAGE/$ACTIVITY" >/dev/null

sleep 3
CURRENT_ACTIVE="$(adb_shell run-as "$PACKAGE" cat "$BUNDLE_ROOT/active" 2>/dev/null | tr -d '\r')"
if [[ "$CURRENT_ACTIVE" != "$ACTIVE" ]]; then
  echo "App 启动后 active 发生变化：$CURRENT_ACTIVE" >&2
  exit 1
fi

echo "本地 WebBundle 已激活"
echo "版本：$ACTIVE"
echo "资源目录：$BUNDLE_ROOT/versions/$VERSION_KEY/resources"
