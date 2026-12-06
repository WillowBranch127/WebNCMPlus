'use strict'
/** 入口：单实例、PAC 强制、窗口、菜单、快捷键、设置界面。 */

const path = require('node:path')
const { app, session, dialog, ipcMain, shell } = require('electron')

const config = require('./config')
const logger = require('./logger')
const proxy = require('./proxy')
const windowMod = require('./window')
const menu = require('./menu')
const shortcuts = require('./shortcuts')
const settingsInject = require('./settings-inject')

app.setName('网易云音乐')
const USER_DATA_DIR = path.join(app.getPath('appData'), 'NeteaseMusicWeb')
const LOG_DIR = path.join(app.getPath('home'), 'Library', 'Logs', 'NeteaseMusicWeb')
app.setPath('userData', USER_DATA_DIR)

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

const state = { win: null, bounds: null, shortcuts: null, isQuitting: false }
/** 录制发起方：'page'（网页内设置页）| 'window'（独立设置窗） */
let recordingOwner = null
let cfg = null
const log = logger

/** 最早期的诊断记录：在拿单实例锁之前就落盘，便于定位「启动即退」类问题 */
function traceEarly (msg) {
  try {
    const fs = require('node:fs')
    const dir = path.join(app.getPath('home'), 'Library', 'Logs', 'NeteaseMusicWeb')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'boot.log'),
      `[${new Date().toISOString()}] ${msg}\n`)
  } catch { /* 诊断用，失败无所谓 */ }
}

traceEarly(`start pid=${process.pid} argv=${JSON.stringify(process.argv)} ` +
           `ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE || ''} ` +
           `userData=${app.getPath('userData')}`)

const gotLock = app.requestSingleInstanceLock()
traceEarly(`requestSingleInstanceLock -> ${gotLock}`)

if (!gotLock) {
  traceEarly('未取得单实例锁，退出（通常表示已有实例在运行）')
  app.quit()
} else {
  // 再次启动（Dock 点击、open -a、Finder 双击）→ 恢复已有窗口，不重建
  app.on('second-instance', () => {
    const win = state.win
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
  })

  app.whenReady().then(bootstrap).catch(err => {
    try { log.error('启动失败:', err?.stack || String(err)) } catch { /* ignore */ }
    dialog.showErrorBox('启动失败', String(err?.message || err))
    app.quit()
  })
}

/** 设置界面需要的元信息 */
function meta () {
  return {
    name: '网易云音乐',
    version: app.getVersion(),
    engine: `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
    configPath: config.configPath(USER_DATA_DIR),
    logPath: log.file || path.join(LOG_DIR, 'app.log')
  }
}

async function bootstrap () {
  log.init(LOG_DIR)
  log.info('==== 启动 ====', 'electron', process.versions.electron, '| chromium', process.versions.chrome)

  const loaded = config.read(USER_DATA_DIR)
  cfg = loaded.cfg
  if (loaded.error) log.warn(loaded.error)
  if (loaded.created) log.info('已生成默认配置:', loaded.file)
  log.info('目标页面:', cfg.app.url)
  log.info('代理模式:', cfg.proxy.mode, '| PAC:', cfg.proxy.pacUrl)

  // —— 1. PAC 可达性预检（未配置 PAC 时跳过） ——
  const pacConfigured = String(cfg.proxy.pacUrl || '').trim().length > 0
  if (cfg.proxy.mode === 'pac' && pacConfigured) {
    const pacCheck = await proxy.checkPacReachable(cfg.proxy.pacUrl)
    if (!pacCheck.ok) {
      log.error('PAC 不可达:', JSON.stringify(pacCheck))
      if (cfg.proxy.requirePacReachable) {
        const choice = dialog.showMessageBoxSync({
          type: 'warning',
          title: 'PAC 代理不可用',
          message: '拉取 PAC 失败，应用将无法按规则走代理。',
          detail: `地址：${cfg.proxy.pacUrl}\n原因：${pacCheck.reason}\n\n` +
                  '继续启动会退回直连（不再经过代理）。建议先确认本地代理服务已启动。',
          buttons: ['仍然启动', '退出'],
          defaultId: 1,
          cancelId: 1
        })
        if (choice === 1) { app.quit(); return }
      }
    } else {
      log.info('PAC 可达:', pacCheck.reason, `${pacCheck.bytes ?? ''}B`)
    }
  }

  // —— 2. 注入 PAC ——
  const applied = await proxy.apply(session.defaultSession, cfg, log)
  if (!applied.ok && cfg.proxy.mode === 'pac') {
    log.error('代理未生效:', JSON.stringify(applied))
    dialog.showMessageBoxSync({
      type: 'error',
      title: '代理未生效',
      message: 'PAC 已加载，但目标域名解析为直连。',
      detail: `目标：${cfg.app.url}\n解析结果：${applied.target || 'DIRECT'}\n\n` +
              `请检查 ${cfg.proxy.pacUrl} 的 FindProxyForURL 是否覆盖 music.163.com。`,
      buttons: ['知道了']
    })
  }

  // —— 3. 快捷键管理器（先建，窗口起来后才能挂钩应用内按键） ——
  state.shortcuts = shortcuts.create({
    log,
    getWin: () => state.win,
    openSettings: () => openSettings(),
    // 原生模块查找路径：开发态与打包态都覆盖
    nativeSearchPaths: () => [
      path.join(__dirname, '..', 'native', 'build', 'nmw_hotkey.node'),
      path.join(process.resourcesPath || '', 'native', 'nmw_hotkey.node'),
      path.join(process.resourcesPath || '', 'app.asar.unpacked', 'native', 'nmw_hotkey.node')
    ]
  })

  // —— 4. 菜单 + 窗口 ——
  menu.build({
    app,
    cfg,
    getWin: () => state.win,
    openSettings: () => openSettings()
  })

  state.win = windowMod.create({ cfg, log, state })
  state.win.on('closed', () => { state.win = null })

  state.shortcuts.apply(cfg)

  // 把「快捷键」面板注入网页自己的设置页
  settingsInject.install(state.win.webContents, { log })
  state.win.webContents.on('did-finish-load', () => {
    settingsInject.pushState(state.win.webContents, hotkeyUiState())
  })

  registerIpc()

  // 调试/截图用：NMW_OPEN_SETTINGS=1 启动时直接打开偏好设置
  if (process.env.NMW_OPEN_SETTINGS) {
    setTimeout(() => openSettings(), 1200)
  }

  // 自测：NMW_SELFTEST=1 验证录制链路与原生注册（不依赖辅助功能授权）
  if (process.env.NMW_SELFTEST) {
    setTimeout(() => runSelfTest(), 2000)
  }
}

/** 内置自测：覆盖"带 Cmd 的组合"与"Option 变形"两类历史 bug */
function runSelfTest () {
  log.info('==== 自检开始 ====')
  const be = state.shortcuts?.registry?.info?.() || {}
  log.info('自检: 后端 =', be.backend)

  const cases = [
    'Command+R',            // 曾被菜单加速键吃掉
    'Command+W',            // 同上
    'Command+Q',            // 同上
    'Command+Alt+P',        // Option 曾被变形为 π
    'Command+Alt+L',        // Option 曾变形为 ¬
    'Command+Alt+=',        // Option 曾变形为 ≠
    'Control+Alt+Up',       // 无 Cmd，纯 Ctrl+Alt
    'Command+Alt+Shift+Down'
  ]
  let pass = 0
  for (const accel of cases) {
    const r = state.shortcuts.registry.validate(accel)
    if (r.ok) {
      pass++
      log.info(`自检: ${accel.padEnd(26)} OK   code=${r.code ?? '-'} echo=${r.echo ?? accel}`)
    } else {
      log.error(`自检: ${accel.padEnd(26)} FAIL ${r.reason}`)
    }
  }
  log.info(`==== 自检结束 ${pass}/${cases.length} ====`)
}

/** 给网页内「快捷键」面板用的状态快照 */
function hotkeyUiState () {
  const st = state.shortcuts?.status() || {}
  return {
    enabled: !!st.enabled,
    backend: st.backend || 'none',
    actions: st.available || [],
    global: { ...(cfg?.shortcuts?.global || {}) },
    app: { ...(cfg?.shortcuts?.app || {}) },
    registered: st.registered || [],
    failed: st.failed || [],
    pacUrl: cfg?.proxy?.pacUrl || ''
  }
}

function openSettings () {
  // 不弹第二个窗口：在网页内打开设置页并切到「快捷键」标签
  const wc = state.win?.webContents
  if (!wc || wc.isDestroyed()) {
    log.warn('设置: 主窗口不可用')
    return null
  }
  log.info('设置: 在主窗口内打开快捷键设置')

  // 合成 MouseEvent 进不了 React 的事件系统，必须用真实输入事件点齿轮
  wc.executeJavaScript(
    `(() => {
       const g = document.querySelector('.cmd-icon-setting');
       if (!g) return null;
       const r = g.getBoundingClientRect();
       return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
     })()`, true
  ).then(async (json) => {
    let pos = null
    try { pos = JSON.parse(json) } catch { /* ignore */ }
    if (!pos) { log.warn('设置: 未找到设置齿轮'); return }

    wc.sendInputEvent({ type: 'mouseDown', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: 1 })

    for (let i = 0; i < 45; i++) {
      await new Promise(r => setTimeout(r, 60))
      const r = await wc.executeJavaScript(`(() => {
        const tab = document.querySelector('.nmw-shortcut-tab');
        if (tab) { tab.click(); return 'switched'; }
        return document.querySelector('.cmd-anchor-link-wrapper') ? 'page-ready' : 'waiting';
      })()`, true).catch(() => 'err')
      if (r === 'switched') { log.info('设置: 已切到快捷键标签'); return }
    }
    log.warn('设置: 切换标签超时')
  }).catch(e => log.warn('设置: 打开失败', e.message))

  return state.win
}


function registerIpc () {
  // 播放器窗口：只读
  ipcMain.handle('nmw:config', () => cfg)
  ipcMain.handle('nmw:shortcuts', () => state.shortcuts?.status() || null)

  // 页面里的设置齿轮 → 打开偏好设置
  ipcMain.on('nmw:open-settings', () => openSettings())

  // 网页内「快捷键」面板的读写通道
  ipcMain.handle('nmw:hotkey-ui', async (_e, { op, payload }) => {
    const wc = state.win?.webContents

    if (op === 'get') {
      return { ok: true, state: hotkeyUiState() }
    }

    if (op === 'start') {
      const { scope, action } = payload || {}
      const r = state.shortcuts.beginRecording(scope, action)
      if (r.ok) recordingOwner = 'page'
      return { ok: r.ok, reason: r.reason }
    }

    if (op === 'stop') {
      state.shortcuts.endRecording(cfg)
      recordingOwner = null
      return { ok: true }
    }

    if (op === 'set-pac') {
      const raw = String(payload?.pacUrl || '').trim()
      if (raw && !/^https?:\/\//i.test(raw) && !raw.startsWith('file://') && !raw.startsWith('/')) {
        return { ok: false, error: 'PAC 地址需以 http:// 或 https:// 开头' }
      }
      const { cfg: next } = config.write(USER_DATA_DIR, {
        proxy: { pacUrl: raw }
      })
      cfg = next
      log.info('设置: PAC 已保存（重启生效）', raw || '(空，直连)')
      return { ok: true, restartRequired: true, pacUrl: cfg.proxy.pacUrl }
    }

    if (op === 'set') {
      const { scope, action, accel } = payload || {}
      if (!action) return { ok: false, error: 'missing action' }

      // 同时更新内存与磁盘，否则页面刷新/应用重启就丢
      const nextGlobal = { ...(cfg.shortcuts.global || {}) }
      const nextApp = { ...(cfg.shortcuts.app || {}) }
      if (scope === 'global') nextGlobal[action] = accel || ''
      else nextApp[action] = accel || ''

      const { cfg: next } = config.write(USER_DATA_DIR, {
        shortcuts: { global: nextGlobal, app: nextApp }
      })
      cfg = next
      state.shortcuts.apply(cfg)
      const st = hotkeyUiState()
      if (wc) settingsInject.pushState(wc, st)
      return { ok: true, state: st }
    }

    if (op === 'toggle') {
      cfg.shortcuts.enabled = !!payload?.enabled
      const { cfg: next } = config.write(USER_DATA_DIR, {
        shortcuts: { enabled: cfg.shortcuts.enabled }
      })
      cfg = next
      state.shortcuts.apply(cfg)
      if (wc) settingsInject.pushState(wc, hotkeyUiState())
      return { ok: true, state: hotkeyUiState() }
    }

    if (op === 'reset') {
      const { cfg: next } = config.write(USER_DATA_DIR, {
        shortcuts: {
          enabled: true,
          global: { ...config.DEFAULTS.shortcuts.global },
          app: { ...config.DEFAULTS.shortcuts.app }
        }
      })
      cfg = next
      state.shortcuts.apply(cfg)
      if (wc) settingsInject.pushState(wc, hotkeyUiState())
      return { ok: true, state: hotkeyUiState() }
    }

    if (op === 'save') {
      const { cfg: next } = config.write(USER_DATA_DIR, {
        shortcuts: { enabled: cfg.shortcuts.enabled, global: cfg.shortcuts.global, app: cfg.shortcuts.app }
      })
      cfg = next
      state.shortcuts.apply(cfg)
      if (wc) settingsInject.pushState(wc, hotkeyUiState())
      return { ok: true, state: hotkeyUiState() }
    }

    return { ok: false, error: 'unknown op' }
  })

  // 录制：开始（临时释放全局热键）/ 停止
  ipcMain.handle('nmw:record:start', (_e, { scope, action }) => {
    const r = state.shortcuts.beginRecording(scope, action)
    return r
  })
  ipcMain.handle('nmw:record:stop', () => {
    return state.shortcuts.endRecording(cfg)
  })

  // 设置窗口
  ipcMain.handle('nmw:settings:get', () => ({
    config: { ...cfg, meta: meta() },
    status: state.shortcuts?.status() || null
  }))

  ipcMain.handle('nmw:settings:save', async (_e, payload) => {
    log.info('设置: 收到保存请求')
    const { cfg: next } = config.write(USER_DATA_DIR, payload)
    cfg = next
    log.info('设置: 已写入配置')

    // 快捷键热应用
    const status = state.shortcuts.apply(cfg)

    // 代理变化 → 重新注入
    try {
      await proxy.apply(session.defaultSession, cfg, log)
    } catch (e) {
      log.error('设置: 重新应用代理失败', e.message)
    }

    // 目标地址变化 → 重新加载
    const win = state.win
    if (win && !win.isDestroyed()) {
      const cur = win.webContents.getURL()
      if (!cur.startsWith(cfg.app.url.split('?')[0].split('#')[0])) {
        log.info('设置: 重新加载页面', cfg.app.url)
        win.loadURL(cfg.app.url).catch(() => {})
      }
    }

    return { config: { ...cfg, meta: meta() }, status }
  })

  ipcMain.handle('nmw:open-config-dir', () => {
    shell.openPath(USER_DATA_DIR).catch(() => {})
  })

  ipcMain.handle('nmw:open-log', () => {
    shell.openPath(log.file || LOG_DIR).catch(() => {})
  })
}

/**
 * 恢复主窗口。
 * 点红灯只是 win.hide()，这里 show() 即可，页面、播放进度、登录态全部保留。
 */
function restoreWindow () {
  const w = state.win
  if (w && !w.isDestroyed()) {
    if (w.isMinimized()) w.restore()
    if (!w.isVisible()) w.show()
    w.focus()
    return w
  }
  // 兜底：窗口真的被销毁了才重建
  state.win = windowMod.create({ cfg, log, state })
  state.win.on('closed', () => { state.win = null })
  state.shortcuts?.attachInputHook()
  return state.win
}

app.on('activate', restoreWindow)

/**
 * 窗口被隐藏后，任何"应用被重新唤起"的迹象都应恢复窗口。
 * macOS 触发 activate / did-become-active 的时机不完全可靠
 * （应用仍被视为活跃时可能都不发），所以这里多挂几个信号。
 */
function restoreIfHidden () {
  if (!cfg) return
  const w = state.win
  if (w && !w.isDestroyed() && !w.isVisible()) restoreWindow()
}

app.on('did-become-active', restoreIfHidden)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  // 标记真正的退出，让窗口的 close 处理器放行（不拦截成 hide）
  state.isQuitting = true
  shortcuts.unregisterAll()
  log.info('退出')
})
