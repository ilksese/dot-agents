#!/usr/bin/env bash
set -euo pipefail

ADB="${ADB:-adb}"
PACKAGE="${PACKAGE:-com.game6x.app.google}"
ACTIVITY="${ACTIVITY:-org.kassadin.group.MainActivity}"

"$ADB" get-state >/dev/null

echo "将清理 $PACKAGE 的全部 App 数据，包括登录态、Cookie、设置和缓存。"
echo "正在恢复 APK 内置 WebBundle..."

"$ADB" shell am force-stop "$PACKAGE"
RESULT="$($ADB shell pm clear "$PACKAGE" | tr -d '\r')"

if [[ "$RESULT" != *Success* ]]; then
  echo "清理 App 数据失败：$RESULT" >&2
  exit 1
fi

"$ADB" shell am start -n "$PACKAGE/$ACTIVITY" >/dev/null

echo "已恢复 APK 内置 WebBundle，并重新启动 App。"
