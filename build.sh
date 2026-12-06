#!/bin/bash
# 打包成自包含 .app：内嵌 Electron 运行时（Chromium），不依赖系统里任何浏览器。
# 直接从 node_modules/electron/dist 组装，不经过 packager 的 zip 解压（该步骤在本机不可靠）。
set -euo pipefail
cd "$(dirname "$0")"

PY="${PY:-/Users/shuzhongliu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/bin/python3}"
APP_NAME="网易云音乐"
DISPLAY_NAME="网易云音乐"
VERSION="1.0.0"
BUNDLE_ID="com.yg.netease.musicweb"
RUNTIME="node_modules/electron/dist/Electron.app"
PB=/usr/libexec/PlistBuddy

echo "==> 1/6 图标"
mkdir -p resources

# 优先使用官方客户端自带的 icns（最准确的品牌图标）
OFFICIAL_ICNS="/Applications/NeteaseMusic.app/Contents/Resources/163Music.icns"
ICON_SRC="${NMW_ICON_SRC:-$OFFICIAL_ICNS}"

if [ -f "$ICON_SRC" ]; then
  cp -f "$ICON_SRC" resources/icon.icns
  echo "    使用官方图标: $ICON_SRC"
else
  # 回退：从网页官方 logo 重建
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
./node_modules/.bin/asar pack build/stage build/app.asar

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
