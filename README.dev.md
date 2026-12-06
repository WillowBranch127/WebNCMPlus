# 开发说明（构建 / 架构 / 技术细节）

> 面向用户的说明见 [README.md](README.md)

# 网易云音乐 Web — 自包含桌面应用（强制 PAC）

把 <https://music.163.com/st/webplayer> 封装成一个**自带运行时的 macOS 应用**：

- **不依赖你系统里装的任何浏览器**（不读 `/Applications/Google Chrome.app`），应用内嵌自己的 Chromium 运行时，拷到任何 Mac 上双击就能跑；
- **永远只打开 `/st/webplayer`**，站点若把页面踢回根路径会自动回弹（限次防循环）；
- **所有请求走 PAC**：`http://127.0.0.1:8080/proxy.pac`，会话级生效，**不改系统代理**；
- 已给「应用内快捷键 / 全局快捷键 + 自定义」留好配置位和动作表，下一版直接接线。

---

## 为什么是 Electron 而不是 Swift/WKWebView

这是硬技术约束，不是偏好问题：

| 方案 | 能否按 App 指定 PAC | 说明 |
|---|---|---|
| Swift + WKWebView / Tauri(wry) | **否** | 请求跑在 `com.apple.WebKit.Networking` 独立进程，只读 SystemConfiguration 的**全局**代理；`connectionProxyDictionary`、`setProxy` 都注入不进去。纯 Swift 想走 PAC 只能 `networksetup` 改系统代理（全局污染，且要管理员权限）。 |
| Electron（本方案） | **是** | `session.setProxy({mode:'pac_script'})` 是 Chromium 原生 PAC 解析器，**会话级**，只影响本应用。自带内核，不需要系统 Chrome。 |
| Rust + CEF | 是 | 同样自带 Chromium，`--proxy-pac-url` 可用；代价是 CEF 二进制 ~1GB、需要 cmake + helper bundle 组装。日后若要「纯 Rust」，可以在这套配置/动作契约不变的前提下换壳。 |

一句话：**PAC 的按应用生效能力只存在于 Chromium 系内核里**。要「不依赖系统 Chrome」又要「精确 PAC」，自带 Chromium 是唯一解。

---

## 目录

```
netease-webplayer/
├── src/
│   ├── main.js          # 入口：单实例、PAC 预检+注入、窗口、IPC、自检
│   ├── config.js        # 默认值 + 用户配置合并
│   ├── proxy.js         # PAC 可达性检查 + setProxy + resolveProxy 自检
│   ├── window.js        # 应用窗口、外链拦截、目标路径守卫
│   ├── menu.js          # 应用菜单（含 ⌘, 偏好设置）
│   ├── shortcuts.js     # ★ 动作表 + 注册/录制逻辑
│   ├── hotkey-backend.js# ★ 原生后端封装（Carbon 优先，Electron 回退）
│   ├── accelerator.js   # ★ 物理键位 → accelerator（规避 Option 字形污染）
│   ├── settings-window.js   # 偏好设置窗口 + 主进程录制捕获
│   ├── settings.html/js     # 设置界面
│   ├── settings-hijack.js   # ★ 接管网页右上角齿轮 → 打开偏好设置
│   ├── preload.js       # 最小桥接（页面只拿到一个「打开设置」）
│   └── logger.js        # 落盘日志
├── native/nmw-hotkey/   # ★ Rust 原生模块（Carbon RegisterEventHotKey）
│   └── src/lib.rs       # 虚拟键码表 + 独立 Carbon 事件循环线程 + 事件队列
├── native/build/nmw_hotkey.node   # 编译产物，打包进 .app
├── config/config.example.json   # 配置参考
├── resources/icon.icns
├── tools/fetch-icon.py  # 从网页抓官方 logo 生成图标
├── build.sh           # asar 打包 + 组装 .app + 签名 + 安装
└── package.json
```

## 构建 / 运行

```bash
npm install          # 拉 electron（运行时 ~280MB）
./build.sh           # 图标 → asar 打包 → 组装 .app → ad-hoc 签名 → 装到 ~/Applications
open ~/Applications/NeteaseMusicWeb.app
```

`build.sh` 是**直接拿 `node_modules/electron/dist/Electron.app` 组装**的（改 Info.plist + 换图标 + 塞 app.asar），
不依赖 `electron-packager` 的 zip 解压步骤。若 `npm install` 的 postinstall 被拦：

```bash
node node_modules/electron/install.js          # 触发运行时下载
# 若解压中途失败（dist 里只剩 LICENSES.chromium.html）：
Z=$(find ~/Library/Caches/electron -name 'electron-v38.8.6-darwin-arm64.zip' | head -1)
rm -rf node_modules/electron/dist && mkdir -p node_modules/electron/dist
unzip -q "$Z" -d node_modules/electron/dist
printf 'Electron.app/Contents/MacOS/Electron' > node_modules/electron/path.txt
```

开发调试（注意本机若设置了 `ELECTRON_RUN_AS_NODE=1`，要先 unset，否则会当 Node 跑）：

```bash
env -u ELECTRON_RUN_AS_NODE npx electron .
NMW_URL=https://music.163.com/st/webplayer NMW_PAC=http://127.0.0.1:8080/proxy.pac npx electron .   # 临时覆盖
```

## 代理怎么保证「始终」生效

1. **预检**：启动先 `fetch` 一次 PAC，确认返回 200 且内容里有 `FindProxyForURL`。拉不到就弹窗让你选择，**不会静默直连**。
2. **注入**：`session.defaultSession.setProxy({ mode: 'pac_script', pacScript: 'http://127.0.0.1:8080/proxy.pac' })`——会话级，系统代理不受影响，你的 Chrome/Safari 照旧。
3. **自检**：注入后立刻双向 `resolveProxy`：
   - `https://music.163.com/st/webplayer` → 必须命中 `PROXY 127.0.0.1:8080`
   - `https://example.com/` → 应为 `DIRECT`（说明 PAC 真被解析了，而不是全局代理）
   - 任一项不符，日志标红并弹窗告警。
4. **留痕**：全过程写 `~/Library/Logs/NeteaseMusicWeb/app.log`。

> 你的 PAC 只把 `music.163.com` / `interface*.music.163.com` / `apm*.music.163.com` 及几个 163 加速 IP 指向 `PROXY 127.0.0.1:8080`，其余 `DIRECT`。因此本应用里只有网易云流量走本地代理，歌词/图片 CDN 等按 PAC 规则自行决定。

## 配置

真实配置：`~/Library/Application Support/NeteaseMusicWeb/config.json`（首启动生成），改完重启生效。

| 键 | 作用 |
|---|---|
| `app.url` | 打开的页面，默认 `https://music.163.com/st/webplayer` |
| `proxy.mode` | `pac`（默认）/ `fixed` / `none` |
| `proxy.pacUrl` | PAC 地址 |
| `proxy.requirePacReachable` | PAC 拉不到时是否弹窗拦一下（默认 true） |
| `window.rememberBounds` | 记住窗口位置大小 |
| `navigation.enforceTargetPath` | 被站点踢回根路径时回弹 `/st/webplayer` |
| `shortcuts.*` | **预留位**，见下 |

## 快捷键（内嵌在网页设置里，与官方客户端一致）

打开网易云右上角齿轮 → 设置页多出一个 **「快捷键」** 标签，布局照官方桌面客户端：
`快捷键 | 功能说明 | (占位) | 全局快捷键`，底部两个勾选 + 恢复默认/保存。

**全程只有一个窗口，没有独立设置窗。** 也不需要 CRX —— 这个应用的内核是我们自己的，
几十行注入就能把标签页挂进网页自己的设置界面，比打包扩展轻得多。

### 默认键位（与官方一致）

| 功能 | 应用内快捷键 | 全局快捷键 |
|---|---|---|
| 播放 / 暂停 | `空格` | `⌥空格` |
| 上一首 | `⌘←` | `⌥⌘←` |
| 下一首 | `⌘→` | `⌥⌘→` |
| 音量加 | `⌘↑` | `⌥⌘↑` |
| 音量减 | `⌘↓` | `⌥⌘↓` |
| 喜欢歌曲 | `⌘L` | `⌥⌘L` |

另有三项应用自有动作（显示/隐藏窗口、唤起窗口、打开设置），默认不占热键，可自行录制。

### 为什么全局热键用 Carbon

`RegisterEventHotKey(keyCode, modifierMask, ...)` 收的是**虚拟键码 + 修饰键位掩码**，
中间没有任何字符映射层。这直接决定了两个问题能不能从根上解决：

| 问题 | 根因 | 现在 |
|---|---|---|
| `⌥P` 录成 `Alt+π` | macOS 的 Option 是"输入修饰键"，`KeyboardEvent.key` 会被换成希腊字母（⌥P→`π`、⌥M→`µ`、⌥L→`¬`、`⌥=`→`≠`） | 录制只用物理键位 `e.code`，交给 Carbon 转虚拟键码；`⌥P` 恒为 `0x23` |
| `⌘R`/`⌘W`/`⌘Q` 录不进去 | 这些组合先被应用菜单加速键吃掉，渲染层收不到 `keydown` | 见下 |

### Carbon 事件循环的坑（必须知道）

`InstallEventHandler` 装好后事件**不会自动派发**，必须有人同线程跑 `RunApplicationEventLoop`。
Electron 主线程跑的是自己的 CFRunLoop，不会替我们 pump Carbon 事件 ——
现象就是"注册返回 status=0，按下毫无反应"。

所以原生模块（`native/nmw-hotkey`，Rust + N-API）把 Carbon 事件循环放在专用后台线程，
注册/注销都 post 到该线程；事件入队后由 JS 侧 30ms 轮询 `poll()` 取走。
没用 N-API 跨线程回调，是因为那条路的载荷在这里反复丢失（String / object 到 JS 都变 null）。

### 录制怎么工作

- 点击键位胶囊 → 页面进入录制态，同时主进程 `unregisterAll()` 释放全局热键
  （否则按 `⌥⌘M` 会先把窗口隐藏掉）
- 按键在**页面内**用 `keydown` + `e.code` 捕获，转成 accelerator 后回写配置
- `Esc` 取消，`Delete` 清除
- 必须带修饰键（`⌘`/`⌃`/`⌥`/`⇧`）或 `F1–F24`

### 抗重渲染

网页是 React，设置页会被重建。注入脚本用 `MutationObserver` 盯着，
发现「有设置页但没有我们的标签」就重注入；所有注入元素带 `data-nmw` 标记便于去重。

### 自检

```bash
NMW_SELFTEST=1 ~/Applications/NeteaseMusicWeb.app/Contents/MacOS/NeteaseMusicWeb
```

逐条验证 8 个曾出问题的组合（`⌘R`/`⌘W`/`⌘Q` 与各类 Option 组合），当前 8/8 通过。

### 权限

普通组合键（含 `⌘`/`⌃`/`⌥`）**不需要**辅助功能授权。

## 卸载

```bash
rm -rf ~/Applications/NeteaseMusicWeb.app
rm -rf "$HOME/Library/Application Support/NeteaseMusicWeb"   # 配置 + 登录态
rm -rf "$HOME/Library/Logs/NeteaseMusicWeb"
```

## 备注

- 首次进站未登录时，站点自己的路由会跳 `/#/login?targetUrl=...`，这是网页播放器的正常登录流程；登录后停在 `/st/webplayer`。若落在**纯根路径**（`https://music.163.com/` 无 hash），守卫生效回弹。
- 硬件媒体键、系统「正在播放」卡片由 Chromium 的 MediaSession 支持，合盖前记得让窗口保持后台运行（`backgroundThrottling: false` 已开，最小化不断音）。
