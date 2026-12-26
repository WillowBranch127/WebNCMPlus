'use strict'
/** 主窗口：应用模式（无地址栏/标签栏），带外链拦截与目标路径守卫。 */

const path = require('node:path')
const { BrowserWindow, shell } = require('electron')

function isInternal (cfg, urlStr) {
  try {
    const host = new URL(urlStr).hostname
    const suffixes = cfg.navigation?.internalHostSuffixes || []
    return suffixes.some(s => host === s || host.endsWith('.' + s))
  } catch {
    return false
  }
}

/** 站点根路径（不含 hash 路由）——不是用户要的 /st/webplayer */
function isBareRoot (urlStr) {
  try {
    const u = new URL(urlStr)
    if (!/(^|\.)music\.163\.com$/.test(u.hostname)) return false
    if (u.pathname !== '/' || u.search) return false
    return u.hash === '' || u.hash === '#/' || u.hash === '#'
  } catch {
    return false
  }
}

/**
 * @param {{cfg:object, log:object, state:{bounds:object|null}, runtime:object}} ctx
 */
function create (ctx) {
  const { cfg, log, state } = ctx
  const saved = cfg.window.rememberBounds ? state.bounds : null

  const win = new BrowserWindow({
    width: saved?.width ?? cfg.window.width,
    height: saved?.height ?? cfg.window.height,
    x: saved?.x,
    y: saved?.y,
    minWidth: cfg.window.minWidth,
    minHeight: cfg.window.minHeight,
    title: cfg.app.title,
    backgroundColor: '#f2f2f7',
    show: false,
    fullscreen: false,
    fullscreenable: true,
    maximizable: true,
    // 隐藏标题栏，红绿灯浮在内容上；拖拽区域由 settings-inject 注入的
    // app-region 样式声明（网页的 draggable class 本身不会让 Electron 拖动窗口）
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 12 },
    // 内容延伸到标题栏下，让网页顶部与窗口顶齐平
    titleBarOverlay: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => {
    if (win.isFullScreen()) win.setFullScreen(false)
    win.show()
  })
  // 兜底：页面异常时也要把窗口显示出来，避免“点了没反应”
  setTimeout(() => { if (!win.isDestroyed() && !win.isVisible()) win.show() }, 4000)

  const wc = win.webContents

  // —— 外链：非站内一律交给系统浏览器，应用内不允许跳出目标站点 ——
  wc.setWindowOpenHandler(({ url }) => {
    if (isInternal(cfg, url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 700,
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
        }
      }
    }
    log.info('外链转系统浏览器:', url)
    shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })

  wc.on('will-navigate', (event, url) => {
    if (!isInternal(cfg, url)) {
      event.preventDefault()
      log.info('拦截站外跳转:', url)
      shell.openExternal(url).catch(() => {})
    }
  })

  // —— 目标路径守卫：站点若把 /st/webplayer 踢回站点根，回弹（限 2 次，防循环） ——
  let bouncesLeft = cfg.navigation?.enforceTargetPath ? 2 : 0
  const loadedAt = Date.now()
  wc.on('did-navigate', (_e, url) => {
    if (bouncesLeft > 0 && isBareRoot(url) && Date.now() - loadedAt < 20000) {
      bouncesLeft--
      log.warn('站点跳回根路径，回弹到目标页:', cfg.app.url)
      win.loadURL(cfg.app.url).catch(err => log.error('回弹失败:', err.message))
    }
  })

  wc.on('did-finish-load', () => {
    log.info('页面就绪:', wc.getTitle(), '|', wc.getURL())
  })

  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return
    if (code === -3) return // ERR_ABORTED，正常中断
    log.error(`加载失败(${code} ${desc}):`, url)
    // 网络抖动/代理启动慢时自动重试一次
    if (!win.__retried) {
      win.__retried = true
      setTimeout(() => {
        if (!win.isDestroyed()) win.loadURL(cfg.app.url).catch(() => {})
      }, 2500)
    }
  })

  wc.on('render-process-gone', (_e, details) => log.error('渲染进程退出:', details))

  win.on('close', (event) => {
    if (cfg.window.rememberBounds) {
      const b = win.getBounds()
      state.bounds = { width: b.width, height: b.height, x: b.x, y: b.y }
    }

    // macOS 惯例：点红色按钮只关闭窗口，不退出应用，也不销毁 webContents。
    // 直接隐藏窗口，这样从 Dock 点回来是瞬间恢复，不用重新加载页面
    // （重新加载既慢又耗能，还会丢失播放状态）。
    // 真正的退出走 Cmd+Q / 菜单退出，那时 isQuitting 为 true，放行。
    if (!state.isQuitting && process.platform === 'darwin') {
      event.preventDefault()
      win.hide()
    }
  })

  if (cfg.window.openDevTools) wc.openDevTools({ mode: 'detach' })

  win.loadURL(cfg.app.url).catch(err => log.error('loadURL 失败:', err.message))

  return win
}

module.exports = { create, isInternal, isBareRoot }
