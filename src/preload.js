'use strict'
/**
 * preload：只做最小桥接。
 *
 * 播放器窗口（远端网易云页面）拿到的是一个受限的快捷键通道：
 *  - __nmwHotkeyBridge(op, payload)：注入到设置页的「快捷键」面板用它读写配置
 *  - __nmwOpenSettings()：仅用于兜底（正常路径是网页自己的设置页）
 *
 * 页面拿不到 Node、fs、任意 IPC——只这几条固定 op。
 */

const { contextBridge, ipcRenderer } = require('electron')

const isLocalFile = location.protocol === 'file:'

if (isLocalFile) {
  // 本地设置窗口（如果将来启用）
  contextBridge.exposeInMainWorld('nmw', {
    getState: () => ipcRenderer.invoke('nmw:settings:get'),
    saveConfig: (p) => ipcRenderer.invoke('nmw:settings:save', p),
    openConfigDir: () => ipcRenderer.invoke('nmw:open-config-dir'),
    openLog: () => ipcRenderer.invoke('nmw:open-log'),
    startRecording: (scope, action) => ipcRenderer.invoke('nmw:record:start', { scope, action }),
    stopRecording: () => ipcRenderer.invoke('nmw:record:stop'),
    onCaptured: (cb) => {
      const h = (_e, d) => cb(d)
      ipcRenderer.on('nmw:shortcut-captured', h)
      return () => ipcRenderer.removeListener('nmw:shortcut-captured', h)
    }
  })
} else {
  /**
   * 网页侧桥接。op 白名单：
   *   get    → 取当前快捷键状态（含动作表、当前绑定、后端）
   *   start  → 开始录制（主进程会临时释放全局热键）
   *   stop   → 取消录制
   *   save   → 保存并热应用
   *   reset  → 恢复默认绑定
   *   toggle → 开关全局快捷键
   */
  const ALLOWED = new Set(['get', 'start', 'stop', 'set', 'save', 'reset', 'toggle', 'set-pac'])

  contextBridge.exposeInMainWorld('__nmwHotkeyBridge', async (op, payload) => {
    if (!ALLOWED.has(op)) return null
    try {
      return await ipcRenderer.invoke('nmw:hotkey-ui', { op, payload })
    } catch (e) {
      return { ok: false, error: String(e?.message || e) }
    }
  })

  // 兜底入口（菜单/齿轮以外的场景）
  contextBridge.exposeInMainWorld('__nmwOpenSettings', () => {
    ipcRenderer.send('nmw:open-settings')
  })
}
