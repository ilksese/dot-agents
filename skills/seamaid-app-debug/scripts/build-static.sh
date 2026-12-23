#!/usr/bin/env bash
set -euo pipefail

TARGET_ENV="${NEXT_PUBLIC_ENV:-beta}"
if [[ $# -gt 0 ]]; then
  case "$1" in
    beta|prod)
      TARGET_ENV="$1"
      ;;
    --env)
      [[ $# -ge 2 ]] || { echo "--env 需要指定 beta 或 prod" >&2; exit 1; }
      TARGET_ENV="$2"
      ;;
    *)
      echo "未知参数：$1（用法：$0 [beta|prod] 或 --env beta|prod）" >&2
      exit 1
      ;;
  esac
fi

case "$TARGET_ENV" in
  beta|prod) ;;
  *)
    echo "静态构建环境必须是 beta 或 prod：$TARGET_ENV" >&2
    exit 1
    ;;
esac

PROJECT_ROOT="$(cd "${PROJECT_ROOT:-$PWD}" && pwd)"
STATIC_EXPORT_DIR="$PROJECT_ROOT/static-export"
PROJECT_CONFIG="$STATIC_EXPORT_DIR/project.config.json"
WORKSPACE="$STATIC_EXPORT_DIR/.work"

[[ -d "$STATIC_EXPORT_DIR" ]] || {
  echo "未找到静态导出模块：$STATIC_EXPORT_DIR" >&2
  exit 1
}
[[ -f "$PROJECT_CONFIG" ]] || {
  echo "未找到静态导出配置：$PROJECT_CONFIG" >&2
  exit 1
}

trim() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

normalize_value() {
  local value
  value="$(trim "$1")"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
  esac
  printf '%s' "$value"
}

read_env_value() {
  local file="$1" key="$2" value
  [[ -f "$file" ]] || return 0
  value="$(sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=[[:space:]]*(.*)$/\2/p" "$file" | head -n 1)"
  normalize_value "$value"
}

read_env_version() {
  local file="$1" value
  value="$(read_env_value "$file" NEXT_PUBLIC_VERSION)"
  if [[ -z "$value" ]]; then
    value="$(read_env_value "$file" version)"
  fi
  printf '%s' "$value"
}

read_yaml_version() {
  local file="$1" value
  [[ -f "$file" ]] || return 0
  value="$(awk '/^version:[[:space:]]*/ { sub(/^version:[[:space:]]*/, ""); print; exit }' "$file")"
  value="${value%%[[:space:]]+#*}"
  normalize_value "$value"
}

OUTPUT_RELATIVE="$(sed -n 's/.*"outputDirectory"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PROJECT_CONFIG" | head -n 1)"
MANIFEST_NAME="$(sed -n 's/.*"manifestName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PROJECT_CONFIG" | head -n 1)"
[[ -n "$OUTPUT_RELATIVE" ]] || { echo "project.config.json 缺少 artifact.outputDirectory" >&2; exit 1; }
[[ -n "$MANIFEST_NAME" ]] || { echo "project.config.json 缺少 artifact.manifestName" >&2; exit 1; }
OUTPUT_DIR="$STATIC_EXPORT_DIR/$OUTPUT_RELATIVE"

VERSION="$(read_env_version "$STATIC_EXPORT_DIR/.env.gaia")"
if [[ -z "$VERSION" ]]; then
  VERSION="$(read_yaml_version "$STATIC_EXPORT_DIR/gaia.yml")"
fi
if [[ -z "$VERSION" ]]; then
  VERSION="$(read_env_version "$PROJECT_ROOT/.env.production")"
fi
[[ -n "$VERSION" ]] || {
  echo "无法确定静态版本，请检查 static-export/.env.gaia、static-export/gaia.yml 或根 .env.production" >&2
  exit 1
}
if [[ "$VERSION" == *$'\n'* || "$VERSION" == *$'\r'* ]]; then
  echo "静态版本号不能为空且必须是单行文本" >&2
  exit 1
fi
[[ "$VERSION" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || {
  echo "预制包版本号无法用于文件名：$VERSION" >&2
  exit 1
}
ARCHIVE="prebuilt-cache-${VERSION}.zip"

cd "$PROJECT_ROOT"
export NEXT_PUBLIC_ENV="$TARGET_ENV"
export STATIC_EXPORT_BROWSER_GATE=false

echo "[静态导出] 本地 ${TARGET_ENV} 构建 ${VERSION}，跳过发布门禁"
pnpm run build:public-scripts
pnpm run static-export:assemble

(
  cd "$WORKSPACE"
  NEXT_PUBLIC_VERSION="$VERSION" \
  STATIC_EXPORT_BUILD=true \
  NODE_ENV=production \
  pnpm exec next build
)

OUT_DIR="$WORKSPACE/out"
STAGED="$WORKSPACE/dist-ready"
NEXT_PUBLIC_VERSION="$VERSION" \
STATIC_EXPORT_BUILD=true \
node "$PROJECT_ROOT/static-export/scripts/finalize.mjs" \
  --out-dir "$OUT_DIR" \
  --project-root "$WORKSPACE"

rm -rf "$STAGED"
cp -R "$OUT_DIR" "$STAGED"

NEXT_PUBLIC_VERSION="$VERSION" \
STATIC_EXPORT_BUILD=true \
pnpm run static-export:prebuilt-cache \
  --source "$OUT_DIR" \
  --version "$VERSION" \
  --output "$STAGED/$ARCHIVE"

# 预制包生成成功后才切换目录，替换失败时恢复上一次的本地预览。
for file in "$MANIFEST_NAME" "$ARCHIVE"; do
  [[ -s "$STAGED/$file" ]] || {
    echo "构建产物为空 $file" >&2
    exit 1
  }
done

PREVIOUS="$WORKSPACE/dist-previous"
if [[ -e "$OUTPUT_DIR" ]]; then
  mv "$OUTPUT_DIR" "$PREVIOUS"
fi
if ! mv "$STAGED" "$OUTPUT_DIR"; then
  if [[ -e "$PREVIOUS" ]]; then
    mv "$PREVIOUS" "$OUTPUT_DIR"
  fi
  echo "替换静态导出目录失败：$OUTPUT_DIR" >&2
  exit 1
fi
rm -rf "$PREVIOUS"
echo "[静态导出] 构建完成 $OUTPUT_DIR"
