'use strict'
/**
 * 全局快捷键后端 —— Carbon RegisterEventHotKey（原生模块 nmw_hotkey.node）
 *
 * 为什么不用 Electron 的 globalShortcut：
 *   Electron 的 accelerator 是字符串，注册时要"字符串 → 键码"解析。
 *   一旦录制环节拿到被 Option 变形的字符（⌥P → 'π'），这条链就废了。
 *   原生模块直接吃"虚拟键码 + 修饰掩码"，中间没有字符概念，物理上不可能错。
 *
 * 事件投递方式：
 *   原生侧把按键事件放进队列，这里用 30ms 轮询取走（poll()）。
 *   30ms 对键盘操作完全无感，且避开了跨线程回调的载荷丢失问题。
 *
 * 回退：
 *   原生模块不可用时退回 Electron globalShortcut，功能不断，只是失去物理键码保障。
 */

const path = require('node:path')

const POLL_INTERVAL_MS = 30

let native = null
let backend = 'none'
let loadError = null
let pollTimer = null

function loadNative (extraPaths = []) {
  const candidates = [
    ...extraPaths,
    path.join(__dirname, '..', 'native', 'build', 'nmw_hotkey.node'),
    path.join(process.resourcesPath || '', 'native', 'nmw_hotkey.node'),
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'native', 'nmw_hotkey.node')
  ].filter(Boolean)

  const tried = []
  for (const p of candidates) {
    try {
      const mod = require(p)
      if (typeof mod.register !== 'function' || typeof mod.poll !== 'function') {
        tried.push({ path: p, reason: 'API 不匹配' })
        continue
      }
      native = mod
      backend = 'carbon'
      loadError = null
      return { ok: true, path: p, backend, tried }
    } catch (e) {
      tried.push({ path: p, reason: e.message })
    }
  }
  backend = 'electron'
  loadError = { tried }
  return { ok: false, backend, loadError, tried }
}

class HotkeyRegistry {
  constructor (log) {
    this.log = log
    this.idToAccel = new Map()     // carbon id → accel
    this.accelToHandler = new Map() // accel(小写) → fn
    this.initialized = false
  }

  init (extraPaths) {
    const r = loadNative(extraPaths)
    if (r.ok) {
      this.log.info('hotkey: Carbon 原生后端已加载', r.path)
    } else {
      const detail = (r.tried || []).map(t => `${t.path}: ${t.reason}`).join(' | ')
      this.log.warn('hotkey: 原生模块不可用，回退 Electron globalShortcut', detail)
    }
    this.initialized = true
    this.startPolling()
    return r
  }

  /** 启动事件轮询（幂等） */
  startPolling () {
    if (backend !== 'carbon' || pollTimer) return
    pollTimer = setInterval(() => {
      if (backend !== 'carbon' || !native) return
      let events
      try {
        events = native.poll()
      } catch (e) {
        this.log.warn('hotkey: poll 失败', e.message)
        return
      }
      for (const ev of events || []) {
        const accel = this.idToAccel.get(ev.id)
        if (!accel) continue
        const fn = this.accelToHandler.get(accel.toLowerCase())
        if (!fn) continue
        try {
          fn()
        } catch (e) {
          this.log.error('hotkey handler 出错', accel, e.message)
        }
      }
    }, POLL_INTERVAL_MS)
    if (pollTimer.unref) pollTimer.unref()
  }

  stopPolling () {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  /** 注册一个热键。返回 { ok, id?, echo?, reason? } */
  register (accel, fn) {
    if (backend === 'carbon' && native) {
      try {
        const parsed = native.parseAccelerator(accel)
        const id = native.register(accel)
        this.idToAccel.set(id, accel)
        this.accelToHandler.set(accel.toLowerCase(), fn)
        this.startPolling()
        return { ok: true, id, echo: parsed.echo, code: parsed.code, modifiers: parsed.modifiers }
      } catch (e) {
        return { ok: false, reason: e.message }
      }
    }

    // 回退
    try {
      const { globalShortcut } = require('electron')
      const ok = globalShortcut.register(accel, fn)
      if (ok) this.accelToHandler.set(accel.toLowerCase(), fn)
      return ok ? { ok: true, echo: accel } : { ok: false, reason: '被系统或其他应用占用' }
    } catch (e) {
      return { ok: false, reason: e.message }
    }
  }

  /** 只校验，不真的注册（用于录制时的即时反馈） */
  validate (accel) {
    if (backend === 'carbon' && native) {
      try {
        const p = native.parseAccelerator(accel)
        return { ok: true, echo: p.echo, code: p.code, modifiers: p.modifiers }
      } catch (e) {
        return { ok: false, reason: e.message }
      }
    }
    return { ok: true, echo: accel }
  }

  unregisterAll () {
    if (backend === 'carbon' && native) {
      try { native.unregisterAll() } catch (e) { this.log.warn('hotkey: unregisterAll 失败', e.message) }
    } else {
      try { require('electron').globalShortcut.unregisterAll() } catch { /* ignore */ }
    }
    this.idToAccel.clear()
    this.accelToHandler.clear()
  }

  shutdown () {
    this.stopPolling()
    this.unregisterAll()
    if (backend === 'carbon' && native) {
      try { native.shutdown() } catch { /* ignore */ }
    }
  }

  info () {
    return {
      backend,
      loadError,
      nativeList: backend === 'carbon' && native ? safe(() => native.list(), []) : null
    }
  }
}

function safe (fn, fallback) {
  try { return fn() } catch { return fallback }
}

module.exports = { HotkeyRegistry, loadNative, get backend () { return backend } }
