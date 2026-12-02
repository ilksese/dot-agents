---
name: use-proxy
description: "Use when the user requests a network proxy, or requests to external services fail, time out, or are slow. Detect and reuse an existing working proxy; report if none is available."
allowed-tools: Bash(*)
---

# Use Proxy

检测并复用已有代理；未找到则报告并停止。仅使用 Bash 工具权限，不安装软件、不下载订阅、不启停进程、不写文件。

不依赖跨工具调用保留 shell 状态：在同一次调用内完成下方探测，并紧接着执行目标命令。

## 探测

```bash
find_proxy() {
  # 1) 已有环境变量（macOS / Linux / Windows Git Bash、MSYS、Cygwin）
  for v in ALL_PROXY all_proxy HTTPS_PROXY https_proxy HTTP_PROXY http_proxy; do
    printenv "$v" 2>/dev/null
  done
  # 2) 系统代理
  case "$(uname -s 2>/dev/null)" in
    Darwin)
      if command -v scutil >/dev/null 2>&1; then
        scutil --proxy 2>/dev/null | tr -d ' ' | awk -F: '
          { v[$1] = $2 }
          END {
            if (v["HTTPEnable"]  == "1") print "http://"   v["HTTPProxy"]  ":" v["HTTPPort"]
            if (v["HTTPSEnable"] == "1") print "http://"   v["HTTPSProxy"] ":" v["HTTPSPort"]
            if (v["SOCKSEnable"] == "1") print "socks5://" v["SOCKSProxy"] ":" v["SOCKSPort"]
          }'
      fi
      ;;
    Linux)
      if command -v gsettings >/dev/null 2>&1; then
        mode=$(gsettings get org.gnome.system.proxy mode 2>/dev/null | tr -d "'")
        if [ "$mode" = "manual" ]; then
          for proto in http https socks; do
            host=$(gsettings get org.gnome.system.proxy.$proto host 2>/dev/null | tr -d "'")
            port=$(gsettings get org.gnome.system.proxy.$proto port 2>/dev/null | tr -d "'")
            [ -n "$host" ] && [ "$host" != "''" ] && [ -n "$port" ] && [ "$port" != "0" ] &&
              echo "${proto}://${host}:${port}" | sed 's|^socks:|socks5:|'
          done
        fi
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*)
      if command -v reg >/dev/null 2>&1; then
        reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable 2>/dev/null |
          grep -q '0x1' &&
          reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer 2>/dev/null |
          awk -F 'REG_SZ' 'NF>1 { gsub(/^[ \t]+|[ \t]+$/, "", $2); print $2 }'
      fi
      if command -v netsh >/dev/null 2>&1; then
        netsh winhttp show proxy 2>/dev/null |
          awk -F: '/Proxy Server/{ gsub(/^[ \t]+/, "", $2); print $2 }'
      fi
      ;;
  esac
  # 3) 本地常见端口
  for p in 7890 7891 7897 1080 6152; do echo "http://127.0.0.1:$p"; done
}

# Windows 注册表 / netsh 可能给出 host:port、http=host:port 或分号列表，统一成 scheme://host:port
normalize_proxy() {
  printf '%s\n' "$1" | tr ';' '\n' | while IFS= read -r item; do
    item=$(printf '%s' "$item" | sed 's/^[ \t]*//;s/[ \t]*$//')
    [ -z "$item" ] && continue
    case "$item" in
      *://*) echo "$item" ;;
      *=*)
        proto=${item%%=*}
        rest=${item#*=}
        case "$proto" in
          socks) echo "socks5://$rest" ;;
          *) echo "$proto://$rest" ;;
        esac
        ;;
      *) echo "http://$item" ;;
    esac
  done
}

# 端口开着不等于能用：必须真发一次外部请求
proxy_ok() {
  curl -s -m 5 -x "$1" -o /dev/null -w '%{http_code}' \
    https://www.gstatic.com/generate_204 2>/dev/null | grep -qE '^(200|204)$'
}

PROXY=""
for raw in $(find_proxy); do   # 故意不加引号：按空白拆成候选
  for p in $(normalize_proxy "$raw"); do
    if proxy_ok "$p"; then PROXY="$p"; break 2; fi
  done
done

if [ -z "$PROXY" ]; then
  echo "未检测到可用代理（已查：*_PROXY 环境变量、macOS/Linux/Windows 系统代理、127.0.0.1:7890/7891/7897/1080/6152）"
  echo "请先启动代理后重试。"
  exit 1
fi

echo "已检测到可用代理"
export ALL_PROXY="$PROXY" HTTP_PROXY="$PROXY" HTTPS_PROXY="$PROXY" \
       all_proxy="$PROXY" http_proxy="$PROXY" https_proxy="$PROXY"
```

`gstatic` 被单独墙时，把 `proxy_ok` 里的 URL 换成 `https://api.github.com` 再跑一次。

## 使用

紧接探测代码，在同一次调用内执行目标命令；以下示例按需选用：

```bash
curl -x "$PROXY" -L -O https://example.com/file
git -c http.proxy="$PROXY" clone https://github.com/user/repo.git
```

代理凭证不得输出到回复或日志。
