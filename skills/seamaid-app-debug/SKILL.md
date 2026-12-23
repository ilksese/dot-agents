---
name: seamaid-app-debug
description: 用于 ksante-web、chogath-web、smolder-web、kassadin-web 的 Android App 静态包与 WebView 调试。当用户提到构建静态包、生成或应用静态资源包到 App、安装本地 WebBundle、替换或恢复 APK 内置底包、模拟器 adb 调试、WebView CDP 排查页面空白、导航或请求问题时使用。
---

# Seamaid App Debug

用于公司前端项目的 Android App 静态 WebBundle 和 WebView 调试。

## 适用范围

只在以下项目中使用：

- `chogath-web`
- `ksante-web`
- `smolder-web`
- `kassadin-web`

开始前确认项目路径、App 包名、Activity 和目标模拟器。不要读取任何 `.env*` 文件。

## 静态包准备

不要假设项目已经存在静态包。默认目标环境是 `beta`，可通过 `NEXT_PUBLIC_ENV=prod` 指定正式环境。

在项目根目录检查以下文件：

```text
<project-root>/static-export/dist
<project-root>/static-export/dist/index.html
<project-root>/static-export/dist/index.txt
<project-root>/static-export/dist/manifest.txt
```

如果目录或任一文件缺失，进入项目根目录，按照当前项目的静态导出流程构建。先为目标环境生成配置，再执行静态发布构建：

```bash
PROJECT_ROOT="${PROJECT_ROOT:-$PWD}"
NEXT_PUBLIC_ENV="${NEXT_PUBLIC_ENV:-beta}"
cd "$PROJECT_ROOT"

case "$NEXT_PUBLIC_ENV" in
  beta)
    pnpm run codegen
    ;;
  prod)
    pnpm run codegen-prod
    ;;
  *)
    echo "NEXT_PUBLIC_ENV 必须是 beta 或 prod" >&2
    exit 1
    ;;
esac

pnpm run xuanyuan-gen
pnpm run gen-config
NEXT_PUBLIC_ENV="$NEXT_PUBLIC_ENV" \
STATIC_EXPORT_BROWSER_GATE=true \
pnpm run static-export:release
```

构建完成后再次确认 `static-export/dist/index.html`、`index.txt` 和 `manifest.txt` 均存在。构建失败时停止调试流程，保留构建错误和目标环境信息。

## 本地构建与静态预览

调试时可跳过发布门禁，复用当前工作区配置快速构建并替换 `static-export/dist`。默认目标环境为 `beta`，可通过第一个参数或 `--env` 指定 `prod`：

```bash
PROJECT_ROOT="${PROJECT_ROOT:-$PWD}" "$SKILL_DIR/scripts/build-static.sh"
PROJECT_ROOT="${PROJECT_ROOT:-$PWD}" "$SKILL_DIR/scripts/build-static.sh" prod
```

首次使用或切换环境前，先按上一节生成目标环境配置。

构建完成后可启动本地静态预览：

```bash
PROJECT_ROOT="${PROJECT_ROOT:-$PWD}" node "$SKILL_DIR/scripts/serve-app-preview.mjs" --port 4178
```

可通过 `--dir` 指定其他静态目录，通过 `--host`、`--port` 覆盖默认监听地址。脚本复用项目 `static-export/lib/config.mjs` 的 `outputDir` 和 `static-export/scripts/serve.mjs` 的动态路由回退规则。

## 本地静态包安装

静态包准备完成后，从项目根目录执行：

```bash
"$SKILL_DIR/scripts/install-local-webbundle.sh"
```

如果当前工作目录不是项目根目录，显式传入：

```bash
PROJECT_ROOT=/path/to/project "$SKILL_DIR/scripts/install-local-webbundle.sh"
```

脚本会读取 App 当前的 `active` 版本，只替换该版本的 `resources`，保留版本状态和 active 指针。这样 App 启动时仍使用合法版本号，同时页面资源来自本地 `static-export/dist`。

完成条件是脚本输出 `本地 WebBundle 已激活`，并且 App 启动后的 active 版本没有变化。

## 恢复 APK 内置底包

本地包验证完成后执行：

```bash
"$SKILL_DIR/scripts/restore-local-webbundle.sh"
```

该操作会清理 App 的全部数据，再从 APK 内置资源初始化 WebBundle。登录态、Cookie、设置和缓存都会被清除。

完成条件是脚本输出 `已恢复 APK 内置 WebBundle，并重新启动 App。`。

## WebView CDP 调试

需要查看页面 DOM、控制台、导航事件或网络请求时，调用 `debug-android-webview` skill，并使用该 skill 目录中的 `scripts/cdp.mjs`。先确认设备在线和 App 进程存在，再执行：

```bash
adb devices
adb shell pidof com.game6x.app.google
node <debug-android-webview-skill-dir>/scripts/cdp.mjs attach --package <package> --fresh
node <debug-android-webview-skill-dir>/scripts/cdp.mjs page
```

记录以下证据：

- 入口 URL 和 pathname
- `history.pushState`、`history.back`、`popstate`
- `beforeunload`、`pagehide`、`pageshow`
- RSC 请求及 HTTP 状态
- 普通 Web 和 App 的底包文件摘要、manifest 条目

调试结束后释放 CDP 连接：

```bash
node <debug-android-webview-skill-dir>/scripts/cdp.mjs stop
adb forward --remove tcp:9222 || true
rm -rf /tmp/webview-debug
```

## 排查顺序

1. 确认项目工作区和设备状态。
2. 检查 `static-export/dist` 的三个必要文件，缺失时按目标环境构建。
3. 确认 App 当前入口 URL 与 active WebBundle 版本。
4. 对比本地 `static-export/dist` 和 App 当前资源的 `index.html`、`index.txt`、目标页面 HTML/RSC、`manifest.txt`。
5. 用安装脚本把当前静态包注入 App。
6. 通过 WebView CDP 复现用户操作并记录请求与页面生命周期事件。
7. 用 Playwright 对比普通 Web 入口和本地静态服务入口。
8. 验证修复后再执行恢复脚本，避免把调试资源留在模拟器中。

## 证据要求

结论必须区分以下几类差异：

- 业务代码差异
- 静态包文件或 manifest 差异
- App WebBundle 入口差异
- WebView 容器行为
- 普通 Web 服务端回退行为

只有在同一 App、同一底包和同一用户操作下记录到请求或生命周期证据，才能确认根因。只看到页面最终刷新不足以判断是 App 主动 reload、Next Router fallback、RSC 404 或 WebView 导航行为。
