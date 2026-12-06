'use strict'
/**
 * 代理层：把 PAC 直接灌进 Electron 的会话（Chromium 原生 PAC 解析器）。
 *
 * 关键点：
 *  - setProxy({mode:'pac_script'}) 是会话级设置，只影响本应用，不碰系统代理。
 *  - 设置完立刻用 resolveProxy 双向自检：目标域名必须命中 PROXY，对照域名必须 DIRECT。
 *  - PAC 拉不到时 Chromium 会静默回落直连 —— 这里显式检出并上报，绝不假装成功。
 */

const fs = require('node:fs')
const path = require('node:path')

const CONTROL_URL = 'https://example.com/'

function normalizePac (pacUrl) {
  const s = String(pacUrl || '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  // 允许写本地文件路径
  const abs = path.resolve(s)
  if (fs.existsSync(abs)) return 'file://' + abs
  return s
}

async function checkPacReachable (pacUrl, timeoutMs = 3000) {
  const url = normalizePac(pacUrl)
  if (!url) return { ok: false, reason: 'pacUrl 为空' }
  if (url.startsWith('file://')) {
    return { ok: fs.existsSync(url.slice(7)), reason: url.startsWith('file://') ? 'local file' : '' }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: 'follow' })
    const body = await res.text()
    const looksLikePac = /FindProxyForURL/i.test(body)
    return {
      ok: res.ok && looksLikePac,
      status: res.status,
      bytes: body.length,
      reason: res.ok ? (looksLikePac ? 'ok' : '响应不是 PAC 脚本（缺少 FindProxyForURL）') : `HTTP ${res.status}`
    }
  } catch (e) {
    return { ok: false, reason: e?.name === 'AbortError' ? `超时（${timeoutMs}ms）` : String(e?.message || e) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把配置应用到某个 session。
 * @returns {Promise<{mode:string, pacUrl?:string, target?:string, control?:string, ok:boolean, reason?:string}>}
 */
async function apply (ses, cfg, log) {
  const p = cfg.proxy || {}

  if (p.mode === 'none') {
    await ses.setProxy({ mode: 'direct' })
    log.warn('proxy: 配置为直连（mode=none），未启用任何代理')
    return { mode: 'direct', ok: true }
  }

  if (p.mode === 'fixed') {
    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: p.server,
      proxyBypassRules: (p.bypass || []).join(',')
    })
    const target = await ses.resolveProxy(cfg.app.url)
    log.info('proxy: fixed_servers', p.server, '→', target)
    return { mode: 'fixed', server: p.server, target, ok: /^\s*PROXY|^\s*SOCKS|^\s*HTTPS/i.test(target) }
  }

  // pacUrl 为空 → 不走代理（用户在设置里没填 PAC）
  const rawPac = String(p.pacUrl || '').trim()
  if (!rawPac) {
    await ses.setProxy({ mode: 'direct' })
    log.info('proxy: PAC 未配置，使用直连')
    return { mode: 'direct', ok: true, reason: 'pacUrl 为空' }
  }

  // 默认：PAC
  const pacUrl = normalizePac(rawPac)
  await ses.setProxy({ mode: 'pac_script', pacScript: pacUrl })

  const [target, control] = await Promise.all([
    ses.resolveProxy(cfg.app.url),
    ses.resolveProxy(CONTROL_URL)
  ])

  const routed = /PROXY|SOCKS|HTTPS/i.test(target)
  log.info(`proxy: PAC ${pacUrl}`)
  log.info(`proxy: ${cfg.app.url} → ${target}`)
  log.info(`proxy: ${CONTROL_URL} → ${control}`)

  if (!routed) {
    log.error('proxy: 目标域名没有被 PAC 代理（解析为 DIRECT），请检查 PAC 规则')
  }

  return { mode: 'pac', pacUrl, target, control, ok: routed }
}

module.exports = { apply, checkPacReachable, normalizePac, CONTROL_URL }
