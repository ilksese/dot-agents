---
name: debug-android-webview
description: Debug Android WebView pages over CDP, and load emulator Chrome pages that a host proxy rejects. Use for blank pages, JavaScript errors, Chrome 37, or ERR_CONNECTION_CLOSED / HTTP 502 in emulator Chrome.
---

# Debug Android WebView via CDP

Use `scripts/cdp.mjs` beside this file. It discovers the WebView debug socket, forwards it, and talks CDP. One-shot commands close the page socket before they exit. `serve` is the only long-lived inspector.

State stays in `/tmp/webview-debug`. Do not install packages into the project being debugged. The helper needs Node 22+ on the host.

## Before attach

Confirm an adb device is online and the app process is running. The app must have called `WebView.setWebContentsDebuggingEnabled(true)`. That switch is static and applies to every WebView in the process. The manifest `debuggable` flag does not turn it on.

Done when `adb devices` shows the target as `device` and the app process exists. If no device is online, start the emulator, launch the app, then attach:

```bash
emulator -avd <avd-name> -no-snapshot &
adb shell am start -n <package>/<activity> -d "<url>"
```

## 1. Attach

`SKILL_DIR` is the directory containing this file.

```bash
node "$SKILL_DIR/scripts/cdp.mjs" attach --package <package>
```

Add `--serial` when more than one device is online. Add `--url <substring>` when more than one page is listed. Add `--socket <name>` only when attach prints several sockets.

Done when the command exits 0 and prints `url` plus `pageId`. A later attach reuses the forward when that page id is still in `http://127.0.0.1:9222/json`. `--fresh`, or `reattach`, discovers again.

The socket name comes from `/proc/net/unix`. The helper strips the leading `@` before `adb forward`. Do not reconstruct the name with `ps`.

Chrome for Android is not a WebView. Pass `--package com.android.chrome`. The helper then forwards `chrome_devtools_remote` instead of `webview_devtools_remote_<pid>`.

## 2. Read the page

```bash
node "$SKILL_DIR/scripts/cdp.mjs" page
node "$SKILL_DIR/scripts/cdp.mjs" eval 'document.body ? document.body.innerHTML.slice(0, 5000) : ""'
```

`page` returns `readyState`, `href`, and `title`. Read that before pulling HTML.

Done when the command prints a value and exits. The page socket is free after that. Repeat `page` or `eval` on the same page. They reuse a live forward.

## 3. Hold a console session

Start `serve` when you need console messages that happen between commands, or you will evaluate many times on the same page. Otherwise stay on step 2.

```bash
node "$SKILL_DIR/scripts/cdp.mjs" serve
curl -s http://127.0.0.1:9333/status
curl -s http://127.0.0.1:9333/page
curl -s http://127.0.0.1:9333/console
curl -s -X POST http://127.0.0.1:9333/eval --data 'document.title'
curl -s -X POST http://127.0.0.1:9333/reattach
node "$SKILL_DIR/scripts/cdp.mjs" stop
```

`serve` binds `127.0.0.1:9333` only. It owns the one page socket and buffers `Console.messageAdded` from the moment it attaches. Messages from before that are gone.

Done when `GET /status` returns `"ok": true`. While it is running, do not open a DevTools window and do not run `page` or `eval`. Those need the same exclusive socket.

`POST /reattach` rediscovers the socket and attaches again. It does not restart the app.

## Emulator Chrome cannot open the site

Use this when `page` shows `chrome-error://` with `ERR_CONNECTION_CLOSED` or `HTTP ERROR 502`, and the host can already fetch that URL through a local HTTP proxy.

The proxy accepts a client on `127.0.0.1` and closes the same tunnel when the client is the emulator. Do not point Chrome or `emulator -http-proxy` at `10.0.2.2:<proxy-port>`. Give Chrome a forwarder that dials the proxy from localhost.

1. Confirm the upstream proxy. `curl -x http://127.0.0.1:<proxy-port>` must return the real page, not an error page. Done when that response contains the expected title.

2. Start the forwarder. It listens on `127.0.0.1:18081` and dials `127.0.0.1:<proxy-port>`:

```bash
node "$SKILL_DIR/scripts/proxy-forward.mjs" start --upstream <proxy-port>
```

Done when it prints `"ok": true`. Leave it running. The next navigation fails when this process stops.

3. Point Chrome at the forwarder. On a userdebug image, Chrome reads `/data/local/tmp/chrome-command-line`. `/proc/<pid>/cmdline` does not show these switches; logcat `cr_CommandLine` does.

```bash
adb shell 'echo "chrome --proxy-server=http://10.0.2.2:18081 --disable-quic --disable-http2 --disable-http3" > /data/local/tmp/chrome-command-line && chmod 644 /data/local/tmp/chrome-command-line && chcon u:object_r:system_file:s0 /data/local/tmp/chrome-command-line'
adb shell am force-stop com.android.chrome
adb shell am start -a android.intent.action.VIEW -d "<url>" -p com.android.chrome
```

`--disable-quic` and `--disable-http2` keep Chrome on the HTTP proxy tunnel. Done when `adb logcat -d | rg cr_CommandLine` shows `10.0.2.2:18081`.

4. Read the page with the helper:

```bash
node "$SKILL_DIR/scripts/cdp.mjs" attach --package com.android.chrome --url <host> --fresh
node "$SKILL_DIR/scripts/cdp.mjs" page
```

Done when `href` is the requested site and `title` is the real page title. `chrome-error://` means the forwarder is down or Chrome is still aimed at the upstream port.

## Human frontend

Open the frontend only while `serve` is stopped and no `page` or `eval` is in flight. Use `devtoolsFrontendUrl` from the attach output. That URL is the frontend paired with this WebView. On Chrome 37, a current `chrome://inspect` frontend speaks a newer protocol than the page.

## Already inspected

Another client owns the page socket. Release the local holder first:

1. `node "$SKILL_DIR/scripts/cdp.mjs" stop`
2. Close a DevTools tab whose websocket is `127.0.0.1:9222`.
3. Run `status`. Attach again when `forwardHealthy` is true, or `reattach` when it is not.

Restart the app only after the user accepts losing the current page. `am force-stop` changes the pid, drops the socket, and destroys the page you are inspecting.

## Session release

Run this when debugging is finished. Stop holders before deleting their pidfiles. Leave the emulator running unless the user asked to shut it down.

1. Release the page inspector:

```bash
node "$SKILL_DIR/scripts/cdp.mjs" stop
```

2. If this session wrote `/data/local/tmp/chrome-command-line` with `10.0.2.2:18081`, remove that file and stop Chrome. A running Chrome keeps the proxy switch until the process exits, and the next launch reads the file again.

```bash
adb shell 'grep -q 10.0.2.2:18081 /data/local/tmp/chrome-command-line 2>/dev/null && rm -f /data/local/tmp/chrome-command-line && am force-stop com.android.chrome'
```

Skip this step when that file is absent or does not mention `10.0.2.2:18081`.

3. Stop the forwarder, then drop the host forward and the state directory:

```bash
node "$SKILL_DIR/scripts/proxy-forward.mjs" stop
adb forward --remove tcp:9222
rm -rf /tmp/webview-debug
```

Done when all of these are true:

- `lsof -nP -iTCP:9333 -sTCP:LISTEN` and `lsof -nP -iTCP:18081 -sTCP:LISTEN` print nothing
- `adb forward --list` has no `tcp:9222`
- `/data/local/tmp/chrome-command-line` is absent, or does not contain `10.0.2.2:18081`
- `/tmp/webview-debug` is gone
- `adb devices` still lists the emulator, unless the user asked to shut it down

## Version

```bash
adb shell dumpsys package com.android.webview | grep versionName
curl -s http://127.0.0.1:9222/json/version
```

Chrome 37 is the old-page-socket case this helper targets. Use the page socket from attach. Do not switch the client to a browser-level CDP attach.

## Emulator disk full

If adb reports no space left on the device, free host caches that the emulator image is using, then retry attach:

```bash
brew cleanup --prune=all
pnpm store prune
rm -rf ~/Library/Caches/CocoaPods/* ~/Library/Developer/Xcode/DerivedData/*
```
