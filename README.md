# WebNCMPlus

把 [music.163.com/st/webplayer](https://music.163.com/st/webplayer) 封装成 macOS 桌面应用。自带浏览器内核，不依赖系统里的 Chrome。

## ✨ Features

- **全局快捷键**：`⌥空格` 播放暂停、`⌥⌘←/→` 切歌、`⌥⌘↑/↓` 调音量、`⌥⌘L` 喜欢，窗口在后台也生效
- **快捷键可自定义**：设置里点键位直接录制，保存立即生效
- **设置内嵌**：快捷键面板做在播放器自己的设置页里，不额外弹窗
- **PAC 代理**：可配置 PAC 地址，只作用于本应用，不改系统代理
- **固定播放器页**：始终打开 `/st/webplayer`，被站点踢回首页会自动跳回
- **外链走系统浏览器**：站外链接不在应用内打开

## ⬇️ Installation

从 [Releases](https://github.com/WillowBranch127/WebNCMPlus/releases) 下载 `网易云音乐.app`，拖到 `~/Applications` 或 `/Applications`。

首次打开若提示「无法验证开发者」，到「系统设置 → 隐私与安全性」点「仍要打开」。

需要 macOS 11 或更高版本，Apple Silicon 与 Intel 均可用。

## 🔨 Building

需要 Node.js、Rust 与 Xcode Command Line Tools。

```bash
npm install
node node_modules/electron/install.js
./build.sh
```

产物在 `build/网易云音乐.app`，构建完成后会同时安装到 `~/Applications`。

## Architecture

```
├── src/                    主进程、窗口、PAC、快捷键、设置注入
├── native/nmw-hotkey/      Rust 原生模块，用 Carbon 注册全局热键
└── tools/                  图标生成、打包、环境体检
```

## License

MIT

---

## 免责声明

本项目修改了网易云音乐网页版的界面与运行方式，但**没有破解**：不破解客户端、不破解加密、不绕过任何付费或版权限制，也不提供任何音乐内容的下载。

- 音乐、歌词、封面等版权归网易云音乐及相应权利人所有
- 需自行拥有合法的网易云音乐账号，本项目不提供账号或会员权益
- PAC 代理需自行配置，与本项目无关
- 按「现状」提供，不附带担保，作者不对使用造成的损失负责
- 请勿用于商业用途或二次分发牟利
- 若权利人认为侵权，请通过 Issue 联系，作者将及时删除

**使用即表示同意上述条款。**
