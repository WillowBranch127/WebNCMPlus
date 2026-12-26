'use strict'
/**
 * 配置层：内置默认值 + 用户可编辑 JSON。
 *
 * 路径：~/Library/Application Support/NeteaseMusicWeb/config.json
 * 修改后由设置界面热应用；环境变量 NMW_URL / NMW_PAC 可临时覆盖（调试）。
 */

const fs = require('node:fs')
const path = require('node:path')

const DEFAULTS = {
  app: {
    // 必须是 webplayer 页面，不要写成站点根路径
    url: 'https://music.163.com/st/webplayer',
    title: '网易云音乐'
  },
  proxy: {
    mode: 'pac',
    // 留空 = 不使用 PAC（直连）；填写后重启生效
    pacUrl: '',
    // 以下仅在 mode='fixed' 时使用（UI 暂未开放，保留以备扩展）
    server: 'http://127.0.0.1:8080',
    bypass: []
  },
  window: {
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    rememberBounds: true,
    openDevTools: false
  },
  navigation: {
    internalHostSuffixes: ['music.163.com', '163.com', '126.net', '127.net', 'netease.com'],
    enforceTargetPath: true
  },
  shortcuts: {
    enabled: true,
    // 与官方桌面客户端一致的键位；空字符串 = 未绑定
    global: {
      'play-pause': 'Alt+Space',           // ⌥空格
      'prev-track': 'Command+Alt+Left',    // ⌥⌘←
      'next-track': 'Command+Alt+Right',   // ⌥⌘→
      'volume-up': 'Command+Alt+Up',       // ⌥⌘↑
      'volume-down': 'Command+Alt+Down',   // ⌥⌘↓
      'like-track': 'Command+Alt+L',       // ⌥⌘L
      'toggle-window': '',
      'show-window': '',
    },
    app: {
      'play-pause': 'Space',
      'prev-track': 'Command+Left',
      'next-track': 'Command+Right',
      'volume-up': 'Command+Up',
      'volume-down': 'Command+Down',
      'like-track': 'Command+L',
      'toggle-window': '',
      'show-window': '',
    }
  }
}

function isPlainObject (v) {
  return v && typeof v === 'object' && !Array.isArray(v)
}

function deepMerge (base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base }
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? deepMerge(base[k], v) : v
  }
  return out
}

function configPath (userDataDir) {
  return path.join(userDataDir, 'config.json')
}

function read (userDataDir) {
  const file = configPath(userDataDir)
  let user = {}
  let error = null
  let created = false

  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      error = `config.json 解析失败，已回退默认值：${e.message}`
      user = {}
    }
  } else {
    created = true
  }

  const cfg = deepMerge(DEFAULTS, user)

  // 升级旧版本自动生成的 900px 默认高度，不覆盖用户自行修改过的尺寸。
  if (user.window?.width === 1280 && user.window?.height === 900) {
    cfg.window.width = DEFAULTS.window.width
    cfg.window.height = DEFAULTS.window.height
  }

  // 旧版本配置缺少新加的快捷键键位 —— 补上默认值，但不覆盖用户已有的设置
  const g = cfg.shortcuts.global || (cfg.shortcuts.global = {})
  for (const [k, v] of Object.entries(DEFAULTS.shortcuts.global)) {
    if (!(k in g)) g[k] = v
  }
  const ap = cfg.shortcuts.app || (cfg.shortcuts.app = {})
  for (const [k, v] of Object.entries(DEFAULTS.shortcuts.app)) {
    if (!(k in ap)) ap[k] = v
  }

  if (process.env.NMW_URL) cfg.app.url = process.env.NMW_URL
  if (process.env.NMW_PAC) cfg.proxy.pacUrl = process.env.NMW_PAC

  if (created || error) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true })
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n')
    } catch (e) {
      if (!error) error = `无法写入 config.json：${e.message}`
    }
  }

  return { cfg, file, created, error }
}

/** 只合并设置界面允许改的字段，防止意外写坏其它配置 */
function write (userDataDir, patch) {
  const file = configPath(userDataDir)
  let current = {}
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { /* 首次写入，忽略 */ }

  const merged = deepMerge(current, patch)
  // 保证必填字段
  merged.app = merged.app || {}
  if (!merged.app.url) merged.app.url = DEFAULTS.app.url
  merged.proxy = merged.proxy || {}
  // pacUrl 允许为空（表示不走 PAC），这里不回填默认值
  if (merged.proxy.pacUrl === undefined) merged.proxy.pacUrl = ''
  if (!merged.proxy.mode) merged.proxy.mode = 'pac'

  fs.mkdirSync(userDataDir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n')
  return { cfg: deepMerge(DEFAULTS, merged), file }
}

module.exports = { DEFAULTS, read, load: read, write, configPath }
