'use strict'
/** 极简日志：打包后没有终端，全部落到 ~/Library/Logs/NeteaseMusicWeb/app.log */

const fs = require('node:fs')
const path = require('node:path')

let stream = null
let file = null

function init (logDir) {
  try {
    fs.mkdirSync(logDir, { recursive: true })
    file = path.join(logDir, 'app.log')
    // 简单轮转：超过 1MB 重命名
    try {
      const st = fs.statSync(file)
      if (st.size > 1024 * 1024) fs.renameSync(file, file + '.1')
    } catch { /* 首次运行没有文件，忽略 */ }
    stream = fs.createWriteStream(file, { flags: 'a' })
  } catch {
    stream = null
  }
}

function write (level, args) {
  const line = `[${new Date().toISOString()}] ${level} ${args.map(a =>
    typeof a === 'string' ? a : JSON.stringify(a)
  ).join(' ')}`
  try { process.stdout.write(line + '\n') } catch { /* ignore */ }
  if (stream) stream.write(line + '\n')
}

module.exports = {
  init,
  get file () { return file },
  info: (...a) => write('INFO ', a),
  warn: (...a) => write('WARN ', a),
  error: (...a) => write('ERROR', a)
}
