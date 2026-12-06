# WebNCMPlus

把 [music.163.com/st/webplayer](https://music.163.com/st/webplayer) 封装成 macOS 桌面应用。

自带浏览器内核，不依赖系统里的 Chrome。比网页版多出全局快捷键、内嵌设置、PAC 代理、无标题栏等能力，用起来更接近官方桌面客户端。

## ✨ Features

### 全局快捷键

网页版做不到——标签页在后台时收不到热键。应用可以在任何场景下响应。

键位与官方桌面客户端一致：

| 功能 | 应用内 | 全局 |
| --- | --- | --- |
| 播放 / 暂停 | `空格` | `⌥空格` |
| 上一首 | `⌘←` | `⌥⌘←` |
| 下一首 | `⌘→` | `⌥⌘→` |
| 音量加 | `⌘↑` | `⌥⌘↑` |
| 音量减 | `⌘↓` | `⌥⌘↓` |
| 喜欢歌曲 | `⌘L` | `⌥⌘L` |

「应用内」= 窗口在前台；「全局」= 任何应用在前台都生效。

另有两项窗口控制可自行绑定：显示/隐藏窗口、唤起窗口。

全局热键通过 macOS Carbon `RegisterEventHotKey` 注册，用虚拟键码而非字符，因此 `⌥P` 不会变成 `π`。

### 快捷键全部可自定义

设置 → 快捷键，点键位胶囊后直接按下组合键录制。

- `Esc` 取消，`Delete` 清除
- 带 `⌘` 的系统组合键也能录制（如 `⌘R`）
- 保存立即生效，无需重启

### 设置内嵌在播放器里

点右上角齿轮 → 设置页多出「快捷键」标签，排版对齐官方客户端。全程一个窗口，不弹独立设置窗。

设置页滚动式定位（与网页一致），点标签自动滚到对应位置。

### PAC 代理

设置 → 播放 → 最下方「PAC 代理」。

- 默认留空 = 直连
- 填入 `http://127.0.0.1:8080/proxy.pac` 这类地址后保存，重启应用生效
- 只作用于本应用，**不改动系统代理**

### 无标题栏

隐藏标题栏，红绿灯直接位于左上角，内容铺满窗口。顶部栏可拖动窗口。

### 其他

- **固定播放器页面**：始终打开 `/st/webplayer`，被站点踢回首页会自动跳回
- **外链走系统浏览器**：站外链接不在应用内打开
- **记住窗口位置和大小**
- **自动播放**：进页面即可出声，不需要先点一下
- **官方图标**：使用网易云音乐官方 App 图标

## ⬇️ Installation

从 [Releases](https://github.com/WillowBranch127/WebNCMPlus/releases) 下载 `网易云音乐.app`，拖到 `~/Applications` 或 `/Applications`。

首次打开若提示「无法验证开发者」，到「系统设置 → 隐私与安全性」点「仍要打开」。

需要 macOS 11 或更高版本，Apple Silicon 与 Intel 均可用。

## 🔨 Building

自己编译需要 Node.js、Rust 与 Xcode Command Line Tools。

```bash
npm install
node node_modules/electron/install.js   # 若 postinstall 被 npm 拦截
./build.sh
```

`build.sh` 会依次完成：生成图标 → 编译 Rust 原生模块 → asar 打包 → 组装 `.app` → ad-hoc 签名 → 安装到 `~/Applications`。

产物在 `build/网易云音乐.app`。构建完成后会同时安装一份到 `~/Applications`。

## Architecture

```
├── src/
│   ├── main.js             入口：单实例、PAC 预检与注入、窗口、IPC
│   ├── proxy.js            PAC 可达性检查 + setProxy + resolveProxy 自检
│   ├── window.js           应用窗口、外链拦截、目标路径守卫
│   ├── shortcuts.js        快捷键动作表 + 注册/录制
│   ├── hotkey-backend.js   原生后端封装（Carbon 优先，Electron 回退）
│   ├── accelerator.js      物理键位 → accelerator
│   ├── settings-inject.js  向网页设置页注入快捷键面板与 PAC 输入项
│   ├── config.js           配置读写
│   └── menu.js / preload.js / logger.js
├── native/nmw-hotkey/      Rust 原生模块（Carbon RegisterEventHotKey）
└── tools/                  图标生成、环境体检脚本
```

几个关键取舍：

**为什么是 Electron 而不是系统 WebView。** WKWebView 的请求跑在 `com.apple.WebKit.Networking` 独立进程，只读系统级代理配置，按应用生效的 PAC 无法注入。要满足「不依赖系统 Chrome」+「精确 PAC」，自带 Chromium 内核是唯一解。

**Carbon 事件循环为什么单独起线程。** `InstallEventHandler` 装好后事件不会自动派发，必须有线程跑 `RunApplicationEventLoop`。Electron 主线程跑自己的 CFRunLoop，不会替我们 pump Carbon 事件——现象是「注册返回 status=0，但按下没反应」。所以事件循环放在独立线程，注册/注销也 post 到该线程执行，事件入队后由 JS 侧 30ms 轮询取走。

**录制为什么用 `e.code` 而非 `e.key`。** macOS 的 Option 是输入修饰键，会在 `key` 上做字符替换（`⌥P` → `π`、`⌥M` → `µ`、`⌥L` → `¬`）。用 `e.key` 录制会把组合键污染成 `Alt+π` 这类无法注册的值。`e.code` 是物理键位，不受布局与 Option 影响。

**录制期间主进程为什么不拦截按键。** 一旦 `preventDefault`，按键就到不了页面，页面内的录制监听收不到，表现为「录制框卡住」或「录不进去」。

更多排障记录见 [README.dev.md](README.dev.md)。

## License

MIT

---

## 免责声明

本项目为个人学习与技术研究用途，非网易公司官方产品，与网易無任何关联。

**使用须知：**

1. 本项目仅对 `music.163.com` 的公开网页进行客户端封装，不修改、不破解、不分发任何音乐内容，不绕过任何付费或版权限制。所有音乐、歌词、封面等内容版权归网易云音乐及相应权利人所有。

2. 使用者需自行拥有合法的网易云音乐账号。本项目不提供账号，不提供会员权益，不存储任何用户凭证到第三方服务器。

3. 全局快捷键与 PAC 代理功能均为本地系统能力封装。使用者自行配置的代理服务与本项目无关，请遵守所在地法律法规及网络服务提供商的使用条款。

4. 本项目按「现状」提供，不附带任何明示或暗示的担保。作者不对使用本软件造成的任何直接或间接损失承担责任，包括但不限于账号异常、数据丢失、设备故障。

5. 请勿将本项目用于商业用途、二次分发牟利，或任何违反网易云音乐用户协议的行为。

6. 若权利人认为本项目侵犯其合法权益，请通过 Issue 联系，作者将在核实后及时删除相关内容。

**使用本项目即表示你已阅读并同意上述条款。**
