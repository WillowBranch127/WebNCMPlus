#!/bin/bash
# 打包成自包含 .app：内嵌 Electron 运行时（Chromium），不依赖系统里任何浏览器。
# 直接从 node_modules/electron/dist 组装，不经过 packager 的 zip 解压（该步骤在本机不可靠）。
set -euo pipefail
cd "$(dirname "$0")"

# Python：优先环境变量，其次系统 python3（仅图标回退路径需要 Pillow）
if [ -z "${PY:-}" ]; then
  if command -v python3 >/dev/null 2>&1; then
    PY="$(command -v python3)"
  else
    PY=""
  fi
fi
APP_NAME="网易云音乐"
DISPLAY_NAME="网易云音乐"
VERSION="1.0.0"
BUNDLE_ID="com.yg.netease.musicweb"
RUNTIME="node_modules/electron/dist/Electron.app"
PB=/usr/libexec/PlistBuddy

echo "==> 0/6 检查 Electron 运行时"
# npm 的 postinstall 常被拦截，electron 的 dist/ 可能不存在或只解压出半个文件。
# 这里做一次自愈：缺失就用缓存里的 zip 手动解开。
if [ ! -x "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
  echo "    运行时缺失或不完整，尝试修复"
  if [ -f node_modules/electron/install.js ]; then
    node node_modules/electron/install.js >/dev/null 2>&1 || true
  fi
  # 仍不完整 → 从缓存 zip 手动解压
  if [ ! -x "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
    CACHED_ZIP="$(find "$HOME/Library/Caches/electron" -name 'electron-v*-darwin-*.zip' 2>/dev/null | head -1)"
    if [ -n "$CACHED_ZIP" ] && [ -f "$CACHED_ZIP" ]; then
      echo "    从缓存解压: $CACHED_ZIP"
      rm -rf node_modules/electron/dist
      mkdir -p node_modules/electron/dist
      unzip -q "$CACHED_ZIP" -d node_modules/electron/dist
      printf 'Electron.app/Contents/MacOS/Electron' > node_modules/electron/path.txt
    fi
  fi
fi
if [ ! -x "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
  echo "错误：Electron 运行时不可用。请先执行 npm install 并确认网络可以下载 Electron。"
  exit 1
fi
echo "    运行时就绪"

echo "==> 1/6 图标"
mkdir -p resources

# 优先级：环境变量 > 仓库自带 > 本机官方客户端 > 网页 logo 重建
OFFICIAL_ICNS="/Applications/NeteaseMusic.app/Contents/Resources/163Music.icns"
REPO_ICON="resources/icon.icns"

if [ -n "${NMW_ICON_SRC:-}" ] && [ -f "${NMW_ICON_SRC}" ]; then
  ICON_SRC="$NMW_ICON_SRC"
elif [ -f "$REPO_ICON" ]; then
  ICON_SRC="$REPO_ICON"
elif [ -f "$OFFICIAL_ICNS" ]; then
  ICON_SRC="$OFFICIAL_ICNS"
else
  ICON_SRC=""
fi

if [ -n "$ICON_SRC" ]; then
  echo "    使用图标: $ICON_SRC"
  # 仓库自带就是目标路径，无需自拷贝
  if [ "$ICON_SRC" != "$REPO_ICON" ]; then
    cp -f "$ICON_SRC" "$REPO_ICON"
  fi
else
  # 回退：从网页官方 logo 重建
  if [ -z "$PY" ]; then
    echo "错误：找不到 python3，无法生成图标。请设置 PY 环境变量后重试。"
    exit 1
  fi
  echo "    未找到官方 icns，改用网页 logo 重建"
  rm -rf build/AppIcon.iconset
  mkdir -p build/AppIcon.iconset
  "$PY" tools/fetch-icon.py build/icon-1024.png >/dev/null
  for s in 16 32 64 128 256 512; do
    sips -z $s $s build/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) build/icon-1024.png --out "build/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  cp build/icon-1024.png "build/AppIcon.iconset/icon_512x512@2x.png"
  iconutil -c icns build/AppIcon.iconset -o resources/icon.icns
fi

echo "==> 2/6 原生热键模块（Rust + Carbon）"
NATIVE_OUT="native/build/nmw_hotkey.node"
if [ -f native/nmw-hotkey/Cargo.toml ]; then
  if command -v cargo >/dev/null 2>&1; then
    # 本机 CommandLineTools 缺少 x86_64 支持，cargo 子进程默认按 x86_64 调 xcrun 会失败，
    # 必须显式指定 linker 与 SDKROOT。

    ( cd native/nmw-hotkey && \
      SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk \
      CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER=/Library/Developer/CommandLineTools/usr/bin/clang \
      cargo build --release ) 2>&1 | sed 's/^/    /'
    mkdir -p native/build
    cp -f native/nmw-hotkey/target/release/libnmw_hotkey.dylib "$NATIVE_OUT"
    echo "    产物: $NATIVE_OUT"
  else
    echo "    ! 未找到 cargo，跳过原生模块（会回退 Electron globalShortcut）"
  fi
fi

echo "==> 3/6 打包应用代码（asar）"
[ -d "$RUNTIME" ] || { echo "缺少 Electron 运行时：${RUNTIME}（先 npm install）"; exit 1; }
rm -rf build/stage build/app.asar
mkdir -p build/stage/src
cp -R src/. build/stage/src/
cat > build/stage/package.json <<EOF
{
  "name": "netease-music-web",
  "productName": "$APP_NAME",
  "version": "$VERSION",
  "private": true,
  "main": "src/main.js"
}
EOF
ASAR_BIN="./node_modules/.bin/asar"
if [ ! -x "$ASAR_BIN" ]; then
  echo "错误：找不到 asar 打包工具。请先执行 npm install（需要 @electron/asar）。"
  exit 1
fi
"$ASAR_BIN" pack build/stage build/app.asar

echo "==> 4/6 组装 .app"
APP="build/${APP_NAME}.app"
rm -rf "$APP"
ditto "$RUNTIME" "$APP"
rm -f "$APP/Contents/Resources/default_app.asar" "$APP/Contents/Resources/electron.icns"
cp build/app.asar "$APP/Contents/Resources/app.asar"

# 原生 .node 必须解包（asar 内不能 dlopen）
if [ -f native/build/nmw_hotkey.node ]; then
  mkdir -p "$APP/Contents/Resources/native"
  cp native/build/nmw_hotkey.node "$APP/Contents/Resources/native/nmw_hotkey.node"
  mkdir -p "$APP/Contents/Resources/app.asar.unpacked/native"
  cp native/build/nmw_hotkey.node "$APP/Contents/Resources/app.asar.unpacked/native/nmw_hotkey.node"
  echo "    已内置原生模块（两处路径都能被找到）"
fi
cp resources/icon.icns "$APP/Contents/Resources/AppIcon.icns"
mv "$APP/Contents/MacOS/Electron" "$APP/Contents/MacOS/${APP_NAME}"

INFO="$APP/Contents/Info.plist"
$PB -c "Set :CFBundleExecutable ${APP_NAME}" "$INFO"
$PB -c "Set :CFBundleName ${APP_NAME}" "$INFO"
$PB -c "Set :CFBundleDisplayName ${DISPLAY_NAME}" "$INFO"
$PB -c "Set :CFBundleIdentifier ${BUNDLE_ID}" "$INFO"
$PB -c "Set :CFBundleIconFile AppIcon" "$INFO"
$PB -c "Set :CFBundleShortVersionString ${VERSION}" "$INFO"
$PB -c "Set :CFBundleVersion ${VERSION}" "$INFO"
$PB -c "Set :LSApplicationCategoryType public.app-category.music" "$INFO"
$PB -c "Delete :ElectronAsarIntegrity" "$INFO" 2>/dev/null || true
$PB -c "Delete :NSBluetoothPeripheralUsageDescription" "$INFO" 2>/dev/null || true
$PB -c "Delete :NSBluetoothAlwaysUsageDescription" "$INFO" 2>/dev/null || true
plutil -lint "$INFO" >/dev/null

echo "==> 5/6 ad-hoc 签名"
codesign --force --deep --sign - "$APP" 2>&1 | sed 's/^/    /' || true
codesign --verify --verbose=1 "$APP" 2>&1 | sed 's/^/    /' || true

echo "==> 6/6 安装到 ~/Applications"
DEST="$HOME/Applications"
mkdir -p "$DEST"
rm -rf "${DEST:?}/${APP_NAME}.app"
ditto "$APP" "$DEST/${APP_NAME}.app"
xattr -dr com.apple.quarantine "$DEST/${APP_NAME}.app" 2>/dev/null || true
LSREG=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
[ -x "$LSREG" ] && "$LSREG" -f "$DEST/${APP_NAME}.app" || true

echo
echo "完成：$DEST/${APP_NAME}.app"
echo "启动：open \"$DEST/${APP_NAME}.app\""
echo "日志：~/Library/Logs/NeteaseMusicWeb/app.log"
echo "配置：~/Library/Application Support/NeteaseMusicWeb/config.json"
