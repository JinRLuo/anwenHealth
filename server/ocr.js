const { execFile } = require('node:child_process')
const { join } = require('node:path')
const { ClientError } = require('./errors')

function recognize(bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(__dirname, 'ocr-worker.js')], {
      timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      signal, env: { NODE_ENV: 'production' }
    }, (error, text) => {
      if (error || !text.trim()) return reject(new ClientError(422, '未能识别文字，请重试或手动填写。'))
      resolve(text.trim())
    })
    child.stdin.on('error', () => {}) // The worker may exit before consuming the entire image.
    child.stdin.end(bytes)
  })
}

module.exports = { recognize }
