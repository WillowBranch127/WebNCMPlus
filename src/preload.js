'use strict'
/**
 * preload：网页侧的快捷键通道。
 *
 * 独立设置窗口已移除（设置面板注入在网页自己的设置页里），
 * 因此这里只暴露一个受限的 op 白名单，页面拿不到 Node 或任意 IPC。
 */

const { contextBridge, ipcRenderer } = require('electron')

// 网页会读取自己的“最大化”状态，再用 resizeTo 把原生窗口铺满屏幕。
// 桌面应用的窗口尺寸由 Electron 管理，网页侧的缩放状态不影响原生窗口。
contextBridge.executeInMainWorld({
  func: () => {
    window.resizeTo = () => {}
    window.resizeBy = () => {}
    window.moveTo = () => {}
    window.moveBy = () => {}
  }
})

/**
 * op 白名单：
 *   get     → 取当前快捷键状态（动作表、绑定、后端、pacUrl）
 *   start   → 开始录制（主进程会临时释放全局热键）
 *   stop    → 结束/取消录制
 *   set     → 写入单个绑定（不落盘，配合 save）
 *   save    → 保存并热应用
 *   reset   → 恢复默认绑定
 *   toggle  → 开关全局快捷键
 *   set-pac → 写入 PAC 地址（重启生效）
 *   focus   → 上报焦点是否在输入框（单键绑定时需要放行打字）
 */
const ALLOWED = new Set(['get', 'start', 'stop', 'set', 'save', 'reset', 'toggle', 'set-pac', 'focus'])

contextBridge.exposeInMainWorld('__nmwHotkeyBridge', async (op, payload) => {
  if (!ALLOWED.has(op)) return null
  try {
    return await ipcRenderer.invoke('nmw:hotkey-ui', { op, payload })
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
})
