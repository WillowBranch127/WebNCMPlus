#!/bin/bash
# 生成可上传到 GitHub Release 的 zip（保留 .app 结构与签名）
set -euo pipefail
cd "$(dirname "$0")/.."

APP="build/网易云音乐.app"
[ -d "$APP" ] || { echo "先执行 ./build.sh"; exit 1; }

OUT="build/WebNCMPlus.zip"
rm -f "$OUT"
# 用 ditto 保留资源分支、符号链接与扩展属性
ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUT"

echo "已生成: $OUT"
ls -lh "$OUT"
