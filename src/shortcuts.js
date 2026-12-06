'use strict'
/**
 * 快捷键层 —— 全局 + 应用内，可自定义，支持运行时热应用。
 *
 * 三个真实踩过的坑，都在这里解决：
 *
 * ① macOS 的 Option 是"输入修饰键"：⌥P 的 key 是 'π' 不是 'p'。
 *    → 一律用物理键位 input.code 转换（见 accelerator.js）。
 *
 * ② ⌘R / ⌘W / ⌘Q 这类组合会先被应用菜单加速键吃掉，页面层根本收不到 keydown。
 *    → 录制不在渲染进程做，改由主进程 webContents.on('before-input-event') 捕获
 *      （它在菜单处理之前触发），渲染进程只负责显示。
 *
 * ③ 录制时按下已注册的全局热键（如 ⌥⌘M），会先把窗口隐藏/切走。
 *    → 进入录制态时临时 unregisterAll()，退出录制后按配置重建。
 */

const { app } = require('electron')
const { buildAccelerator, normalize } = require('./accelerator')
const { HotkeyRegistry } = require('./hotkey-backend')

const ACCELERATOR_HINT =
  '点「录制」后直接按组合键。必须带修饰键（⌘ / ⌃ / ⌥ / ⇧ 至少一个）' +
  '或使用 F1–F24。录 ⌘R⌘W 这类系统菜单键也没问题——由主进程直接捕获。'

const DEFAULT_BINDINGS = {
  // —— 以下与官方桌面客户端一致 ——
  'play-pause':    'Alt+Space',           // 官方：⌥空格
  'prev-track':    'Command+Alt+Left',    // 官方：⌥⌘←
  'next-track':    'Command+Alt+Right',   // 官方：⌥⌘→
  'volume-up':     'Command+Alt+Up',      // 官方：⌥⌘↑
  'volume-down':   'Command+Alt+Down',    // 官方：⌥⌘↓
  'like-track':    'Command+Alt+L',       // 官方：⌥⌘L
  // —— 应用自有（不在官方表格里，默认不占热键）——
  'toggle-window': '',
  'show-window': '',
}

/** 应用内快捷键的官方默认值 */
const DEFAULT_APP_BINDINGS = {
  'play-pause':    'Space',
  'prev-track':    'Command+Left',
  'next-track':    'Command+Right',
  'volume-up':     'Command+Up',
  'volume-down':   'Command+Down',
  'like-track':    'Command+L',
  'toggle-window': '',
  'show-window':   '',
}

/**
 * 页面内操作。实测结论：
 *  - 播放条按钮的 title 会随状态切换：暂停态 title="播放"，播放态 title="暂停"。
 *  - 绝不能用「全局找 title=播放，找不到再找暂停」——播放态时全站还有歌单卡片的
 *    播放按钮，会被误命中，导致从列表里插播。
 *  - 正确做法：只在 <footer> 内找，且优先当前存在的那一个。
 *  - 页面没有 <audio>（WebAudio），也没设 MediaSession。
 */
const PAGE_HELPERS = `
  const foot = () => document.querySelector('footer');
  const byTitle = (t) => {
    // 播放条会随状态重渲染，偶尔一帧内找不到；先直接找，找不到再全局兜底
    const f = foot();
    const inFoot = f && f.querySelector('[title="' + t + '"]');
    if (inFoot) return inFoot;
    const all = document.querySelectorAll('[title="' + t + '"]');
    // 兜底只在唯一命中时采用，避免误点歌单卡片上的同名按钮
    return all.length === 1 ? all[0] : null;
  };
  const clickTitle = (t) => {
    const el = byTitle(t);
    if (!el) return 'no:' + t;
    el.click();
    return 'clicked:' + t;
  };
  /**
   * 按多个候选 title 依次尝试点击。
   * 网易云的按钮 title 会随状态翻转：
   *   喜欢 / 取消喜欢   静音 / 解除静音   播放 / 暂停
   * 固定只找其中一个必然在某状态下失效。
   */
  const clickAny = (candidates) => {
    for (const t of candidates) {
      const el = byTitle(t);
      if (el) { el.click(); return 'clicked:' + t; }
    }
    return 'no:' + candidates.join('|');
  };

  /** 带重试的点击：应对切换歌曲时的重渲染空窗 */
  const clickTitleRetry = (t, tries) => {
    let n = 0;
    const attempt = () => {
      const el = byTitle(t);
      if (el) { el.click(); return 'clicked:' + t; }
      if (++n < (tries || 6)) {
        return new Promise(res => setTimeout(() => res(attempt()), 120));
      }
      return 'no:' + t;
    };
    return attempt();
  };
  const togglePlay = () => {
    const f = foot();
    if (!f) return 'no:footer';
    const btn = f.querySelector('[title="暂停"]') || f.querySelector('[title="播放"]');
    if (!btn) return 'no:playbtn';
    const label = btn.getAttribute('title');
    btn.click();
    return 'clicked:' + label;
  };
`

function buildActions (ctx) {
  const win = () => ctx.getWin()
  const js = (code) => {
    const w = win()
    if (!w || w.isDestroyed()) return
    w.webContents.executeJavaScript(`(() => { ${PAGE_HELPERS}\n${code} })()`, true)
      .then(r => { if (r && String(r).startsWith('no:')) ctx.log.warn('页面未找到控件', r) })
      .catch(err => ctx.log.warn('executeJavaScript 失败:', err.message))
  }

  return {
    // ——— 官方客户端表格顺序 ———
    'play-pause': {
      label: '播放 / 暂停', order: 1, scope: 'global',
      run: () => js(`return togglePlay();`)
    },
    'prev-track': {
      label: '上一首', order: 2, scope: 'global',
      run: () => js(`return clickTitleRetry('上一首')`)
    },
    'next-track': {
      label: '下一首', order: 3, scope: 'global',
      run: () => js(`return clickTitleRetry('下一首')`)
    },
    'volume-up': {
      label: '音量加', order: 4, scope: 'global',
      run: () => js(`
        const v = byTitle('静音') || byTitle('解除静音') || byTitle('取消静音') || byTitle('音量');
        if (!v) return 'no:volume';
        v.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        return 'ok';`)
    },
    'volume-down': {
      label: '音量减', order: 5, scope: 'global',
      run: () => js(`
        const v = byTitle('静音') || byTitle('解除静音') || byTitle('取消静音') || byTitle('音量');
        if (!v) return 'no:volume';
        v.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        return 'ok';`)
    },
    'like-track': {
      label: '喜欢歌曲', order: 6, scope: 'global',
      run: () => js(`return clickAny(['喜欢', '取消喜欢', '已喜欢'])`)
    },
    // ——— 应用自有 ———
    'toggle-window': {
      label: '显示 / 隐藏窗口', order: 20, scope: 'global',
      run: () => {
        const w = win()
        if (!w || w.isDestroyed()) return
        if (w.isVisible() && w.isFocused()) w.hide()
        else { w.show(); w.focus() }
      }
    },
    'show-window': {
      label: '唤起窗口', order: 21, scope: 'global',
      run: () => { const w = win(); if (w && !w.isDestroyed()) { w.show(); w.focus() } }
    },
  }
}

class ShortcutManager {
  constructor (ctx) {
    this.ctx = ctx
    this.actions = buildActions(ctx)
    this.globalBindings = {}
    this.registered = []
    this.failed = []
    this.appBindings = {}
    this.enabled = false
    this.recording = null   // 录制态：{ scope, action, senderId }
    this.registry = new HotkeyRegistry(ctx.log)
    this.backend = 'none'
  }

  /** 按配置注册全部热键；录制态时跳过（避免抢键） */
  apply (cfg) {
    this.cfg = cfg
    this.unregisterAll()
    this.enabled = !!(cfg.shortcuts && cfg.shortcuts.enabled)
    if (!this.enabled) {
      this.ctx.log.info('shortcuts: 已关闭（enabled=false），不占用系统热键')
      return this.status()
    }

    // 首次注册前装载后端（原生优先）
    if (this.backend === 'none') {
      const r = this.registry.init(
        this.ctx.nativeSearchPaths ? this.ctx.nativeSearchPaths() : []
      )
      this.backend = r.backend
    }

    const conf = cfg.shortcuts || {}
    for (const [action, accel] of Object.entries(conf.global || {})) {
      if (!accel) continue
      const def = this.actions[action]
      if (!def) { this.failed.push({ action, accelerator: accel, reason: '未知动作' }); continue }

      const key = normalize(accel)
      if (this.globalBindings[key]) {
        this.failed.push({ action, accelerator: accel, reason: `与 ${this.globalBindings[key]} 重复` })
        continue
      }
      const r = this.registry.register(accel, () => {
        try { def.run() } catch (e) { this.ctx.log.error('快捷键执行失败', action, e.message) }
      })
      if (r.ok) {
        this.globalBindings[key] = action
        this.registered.push({
          action, accelerator: accel, label: def.label,
          echo: r.echo || accel, backend: this.backend
        })
        this.ctx.log.info(`shortcuts: 全局 ${action} = ${accel}` +
          (r.echo && r.echo !== accel ? ` (回显 ${r.echo})` : ''))
      } else {
        this.failed.push({ action, accelerator: accel, reason: r.reason || '注册失败' })
        this.ctx.log.warn(`shortcuts: 注册失败 ${action} = ${accel}: ${r.reason || ''}`)
      }
    }

    for (const [action, accel] of Object.entries(conf.app || {})) {
      if (!accel) continue
      const def = this.actions[action]
      if (!def) { this.failed.push({ action, accelerator: accel, reason: '未知动作' }); continue }
      this.appBindings[normalize(accel)] = action
      this.ctx.log.info(`shortcuts: 应用内 ${action} = ${accel}`)
    }

    this.attachInputHook()
    return this.status()
  }

  /**
   * 主窗口统一按键钩子：录制优先，其次应用内快捷键。
   * 必须在 before-input-event 里做——它先于菜单加速键触发，
   * 所以 ⌘R / ⌘W / ⌘Q 才能被录到。
   */
  attachInputHook () {
    const w = this.ctx.getWin()
    if (!w || w.isDestroyed() || w.__nmwKeyHooked) return
    w.__nmwKeyHooked = true

    w.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return

      // 录制期间：主进程完全不拦截。
      // 原因：一旦 preventDefault，按键就到不了页面，页面内的录制监听收不到，
      // 会出现"录制框卡在按下组合键…"或"录不进去"。
      // 录制由页面 keydown + e.code 完成（物理键位，绕开 Option 变希腊字母）。
      if (this.recording) return

      // 应用内快捷键
      const { accel } = buildAccelerator(input)
      if (!accel) return
      const action = this.appBindings[normalize(accel)]
      if (!action) return
      event.preventDefault()
      try { this.actions[action].run() } catch (e) {
        this.ctx.log.error('应用内快捷键失败', action, e.message)
      }
    })
  }

  /* ---------- 录制 ---------- */

  /**
   * 进入录制态：立刻释放所有全局热键，避免用户录 ⌥⌘M 时窗口被切走。
   * @returns {{ok:boolean, status:object}}
   */
  beginRecording (scope, action) {
    if (!this.actions[action]) return { ok: false, reason: '未知动作' }
    this.registry?.unregisterAll()
    this.recording = { scope, action }
    this.attachInputHook()
    this.ctx.log.info(`shortcuts: 进入录制 ${scope}/${action}（全局热键已临时释放）`)
    return { ok: true, status: this.status() }
  }

  /** 结束录制并按配置恢复全局热键 */
  endRecording (savedCfg) {
    this.recording = null
    this.ctx.log.info('shortcuts: 退出录制，恢复全局热键')
    if (savedCfg) return this.apply(savedCfg)
    // 没传就按上次的配置恢复
    return this.apply(this.cfg)
  }

  /** 录制态下把捕获到的组合键交给渲染层显示，由渲染层决定是否采纳 */
  deliverToRecorder (accel) {
    const settingsWin = this.ctx.getSettingsWin?.()
    if (!settingsWin || settingsWin.isDestroyed()) return false
    settingsWin.webContents.send('nmw:shortcut-captured', {
      ...this.recording, accel
    })
    return true
  }

  unregisterAll () {
    this.registry?.unregisterAll()
    this.globalBindings = {}
    this.registered = []
    this.failed = []
    this.appBindings = {}
  }

  status () {
    return {
      enabled: this.enabled,
      backend: this.backend,
      recording: this.recording,
      registered: this.registered.slice(),
      failed: this.failed.slice(),
      available: Object.entries(this.actions).map(([id, d]) => ({
        id,
        label: d.label,
        scope: d.scope || 'global',
        order: d.order ?? 99
      })),
      defaults: DEFAULT_BINDINGS,
      hint: ACCELERATOR_HINT
    }
  }
}

let manager = null
function create (ctx) { manager = new ShortcutManager(ctx); return manager }
function unregisterAll () { if (manager) manager.unregisterAll() }
function get () { return manager }

module.exports = {
  create, get, unregisterAll, ShortcutManager,
  DEFAULT_BINDINGS, ACCELERATOR_HINT
}
