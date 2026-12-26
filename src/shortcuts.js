'use strict'
/**
 * 快捷键层 —— 全局 + 应用内，可自定义，支持运行时热应用。
 *
 * 两个真实踩过的坑，都在这里解决：
 *
 * ① macOS 的 Option 是"输入修饰键"：⌥P 的 key 是 'π' 不是 'p'。
 *    → 一律用物理键位 input.code 转换（见 accelerator.js）。
 *
 * ② 录制时按下已注册的全局热键（如 ⌥⌘M），会先把窗口隐藏/切走。
 *    → 进入录制态时临时 unregisterAll()，退出录制后按配置重建。
 *
 * 录制本身在页面内做（settings-inject.js 的 keydown + e.code）：
 * 主进程的 before-input-event 在录制期间完全不拦截，
 * 否则 preventDefault 会让按键到不了页面，录制框会卡住。
 * 本文件的 before-input-event 只服务应用内快捷键的匹配。
 */

const { app } = require('electron')
const { buildAccelerator, normalize } = require('./accelerator')
const { HotkeyRegistry } = require('./hotkey-backend')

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
  /**
   * 音量保存在播放器 Redux 状态中，页面没有可直接控制的 audio 元素。
   * 沿用页面自己的 setVolume 动作，避免合成键盘事件无法改变实际音量。
   */
  const playerStore = () => {
    const root = document.getElementById('root');
    if (!root) return null;
    const fiberKey = Object.keys(root).find(k =>
      k.startsWith('__reactContainer') || k.startsWith('__reactFiber$'));
    const first = fiberKey && root[fiberKey];
    if (!first) return null;
    const queue = [first];
    const seen = new Set();
    while (queue.length) {
      const fiber = queue.shift();
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      const store = fiber.memoizedProps && fiber.memoizedProps.store;
      if (store && typeof store.getState === 'function' && typeof store.dispatch === 'function') return store;
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
      if (fiber.return) queue.push(fiber.return);
    }
    return null;
  };
  const changeVolume = (delta) => {
    const store = playerStore();
    if (!store) return 'no:player-store';
    const before = Number((store.getState().playing || {}).playingVolume);
    if (!Number.isFinite(before)) return 'no:volume-state';
    const volume = Math.round(Math.min(1, Math.max(0, before + delta)) * 100) / 100;
    store.dispatch({ type: 'playing/setVolume', payload: { volume } });
    store.dispatch({ type: 'playing/onVolumeUpdate', payload: { playingVolume: volume } });
    return 'volume:' + volume;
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
      run: () => js(`return changeVolume(0.05);`)
    },
    'volume-down': {
      label: '音量减', order: 5, scope: 'global',
      run: () => js(`return changeVolume(-0.05);`)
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
      // 会出现"录制框卡住"或"录不进去"。
      // 录制由页面 keydown + e.code 完成（物理键位，绕开 Option 变希腊字母）。
      if (this.recording) return

      // 应用内快捷键
      const { accel } = buildAccelerator(input)
      if (!accel) return
      const action = this.appBindings[normalize(accel)]
      if (!action) return

      // 单键绑定（无 ⌘/⌃/⌥）在输入框里必须放行，否则打字会触发播放控制。
      // 焦点状态由页面侧 focusin/focusout 同步上报（this.editableFocused），
      // 因为 before-input-event 是同步回调，没法现场去查 DOM。
      const hasCmdLike = input.meta || input.command || input.control || input.alt
      if (!hasCmdLike && this.editableFocused) return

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

  unregisterAll () {
    this.registry?.unregisterAll()
    this.globalBindings = {}
    this.registered = []
    this.failed = []
    this.appBindings = {}
    /** 页面焦点是否在可输入元素上（由页面 focusin/focusout 上报） */
    this.editableFocused = false
  }

  /** 页面焦点变化时由 main 调用 */
  setEditableFocused (v) {
    this.editableFocused = !!v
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
      }))
    }
  }
}

let manager = null
function create (ctx) { manager = new ShortcutManager(ctx); return manager }
function unregisterAll () { if (manager) manager.unregisterAll() }
function shutdown () { if (manager) manager.registry.shutdown() }

module.exports = { create, unregisterAll, shutdown, ShortcutManager }
