'use strict'
/**
 * 按键 → accelerator（主进程侧，物理键位）。
 *
 * 核心原则：只用 input.code（物理键位），永远不用 input.key。
 *
 * macOS 的 Option 是"输入修饰键"，会在 key 上做字符替换：
 *   ⌥P → 'π'   ⌥M → 'µ'   ⌥L → '¬'   ⌥= → '≠'   ⌥, → '≤'
 * 一旦拿 key 去拼 accelerator，就会得到 Alt+π 这种无法注册的垃圾值——
 * 这正是"Option 按键录成希腊字母"的根因。
 *
 * input.code 是键盘物理位置（KeyP / KeyM / Equal），不受 Option 变换、
 * 输入法、键盘布局影响。再交给原生模块映射成 Carbon 虚拟键码。
 *
 * 另：⌘R / ⌘W / ⌘Q 会被应用菜单加速键抢先处理，所以录制必须在主进程
 * before-input-event 里做（它先于菜单触发），不能在渲染进程监听 keydown。
 */

/** code → accelerator 键名（与原生模块的键码表对齐） */
const CODE_TO_KEY = {
  Space: 'Space', Tab: 'Tab', Enter: 'Return', NumpadEnter: 'Return',
  Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Escape: 'Escape',

  ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',

  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', IntlBackslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/',

  CapsLock: 'CapsLock', PrintScreen: 'Help',

  NumpadAdd: 'numadd', NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult', NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',

  VolumeUp: 'VolumeUp', VolumeDown: 'VolumeDown', VolumeMute: 'VolumeMute',
  AudioVolumeUp: 'VolumeUp', AudioVolumeDown: 'VolumeDown', AudioVolumeMute: 'VolumeMute'
}

/** 只表示"修饰键按着"，不构成完整组合 */
const MODIFIER_CODES = new Set([
  'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight',
  'CapsLock', 'NumLock', 'Fn', 'FnLock', 'OSLeft', 'OSRight', 'Hyper', 'Super'
])

/** 无修饰键时会抢走正常输入的主键 */
const PLAIN_CHAR = /^([A-Z]|[0-9]|`|-|=|\[|\]|\\|;|'|,|\.|\/)$/

/** 物理键位 → accelerator 键名 */
function codeToKey (code) {
  if (!code) return null
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^Numpad[0-9]$/.test(code)) return 'num' + code.slice(6)
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
  return CODE_TO_KEY[code] || null
}

/**
 * before-input-event 的 input → accelerator
 * @returns {{accel: string|null, reason: string|null}}
 */
function buildAccelerator (input) {
  if (!input || input.type !== 'keyDown') return { accel: null, reason: 'not-keydown' }
  if (MODIFIER_CODES.has(input.code)) return { accel: null, reason: 'modifier-only' }

  const key = codeToKey(input.code)
  if (!key) return { accel: null, reason: 'unknown-key' }

  const mods = []
  if (input.meta || input.command) mods.push('Command')
  if (input.control) mods.push('Control')
  if (input.alt) mods.push('Alt')
  if (input.shift) mods.push('Shift')

  // 裸字符会吃掉正常输入；功能键（F1-F24、方向键等）允许裸用
  if (mods.length === 0 && PLAIN_CHAR.test(key)) {
    return { accel: null, reason: 'needs-modifier' }
  }

  return { accel: [...mods, key].join('+'), reason: null }
}

/** 归一化，仅用于比较重复绑定 */
function normalize (accel) {
  if (!accel || typeof accel !== 'string') return ''
  return accel.trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/commandorcontrol/g, 'cmdorctrl')
    .replace(/command/g, 'cmd')
    .replace(/control/g, 'ctrl')
    .replace(/option/g, 'alt')
    .replace(/return/g, 'enter')
    .replace(/escape/g, 'esc')
}

module.exports = {
  codeToKey, buildAccelerator, normalize,
  CODE_TO_KEY, MODIFIER_CODES, PLAIN_CHAR
}
