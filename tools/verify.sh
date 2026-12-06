#!/bin/bash
# 体检：PAC 可达性 + 应用是否按 PAC 走代理 + 页面是否停在 /st/webplayer
set -uo pipefail
PAC="${PAC:-http://127.0.0.1:8080/proxy.pac}"
LOG="$HOME/Library/Logs/NeteaseMusicWeb/app.log"
CFG="$HOME/Library/Application Support/NeteaseMusicWeb/config.json"
APP="$HOME/Applications/NeteaseMusicWeb.app"

echo "== 1. PAC =="
curl -sS --max-time 4 -o /tmp/nmw-pac.js -w "  HTTP %{http_code}  %{size_download}B\n" "$PAC" || echo "  ✗ PAC 拉取失败"
grep -q FindProxyForURL /tmp/nmw-pac.js 2>/dev/null && echo "  ✓ 内容是 PAC 脚本" || echo "  ✗ 不像 PAC"

echo "== 2. 应用 =="
[ -d "$APP" ] && echo "  ✓ $APP" || echo "  ✗ 未安装（先跑 ./build.sh）"

echo "== 3. 配置 =="
[ -f "$CFG" ] && grep -E '"url"|"pacUrl"|"mode"' "$CFG" | sed 's/^/  /' || echo "  尚未生成（首次启动后出现）"

echo "== 4. 最近一次启动的代理自检 =="
if [ -f "$LOG" ]; then
  grep -E 'proxy:|目标页面|页面就绪|PAC 不可达|代理未生效' "$LOG" | tail -12 | sed 's/^/  /'
else
  echo "  暂无日志"
fi

echo "== 5. 进程 =="
ps -Ao pid,args | grep -F -- "NeteaseMusicWeb.app/Contents/MacOS" | grep -v grep | head -2 | cut -c1-140 | sed 's/^/  /' || echo "  未运行"
