const assert = require('node:assert/strict')
const userDir = 'wxfile://usr'
const base = userDir + '/anwen-v1'
const source = { path: 'wxfile://tmp/report', name: '报告.PDF', source: '微信聊天' }
const pdf = Buffer.from('%PDF-1.7\nexample\n%%EOF')
// Simulate a WeChat sandbox in memory. A cold start keeps files, not modules.
function fakeFiles() {
  const entries = new Map([[source.path, pdf]])
  const dirs = new Set([userDir])
  const read = path => {
    if (!entries.has(path)) throw new Error('Missing ' + path)
    return entries.get(path)
  }
  return {
    entries,
    statSync(path) { return { size: read(path).length } },
    mkdirSync(path) { dirs.add(path) },
    readdirSync(path) {
      if (!dirs.has(path)) throw new Error('Missing ' + path)
      return [...dirs, ...entries.keys()].filter(p => p.slice(0, p.lastIndexOf('/')) === path)
        .map(p => p.slice(path.length + 1))
    },
    readFileSync(path, encoding, position, length) {
      return read(path).toString(encoding, position, position + length || undefined)
    },
    writeFileSync(path, value, encoding) { entries.set(path, Buffer.from(value, encoding)) },
    renameSync(from, to) {
      assert(!entries.has(to))
      entries.set(to, read(from))
      entries.delete(from)
    },
    unlinkSync(path) { if (!entries.delete(path)) throw new Error('Missing ' + path) },
    copyFile({ srcPath, destPath, success }) {
      entries.set(destPath, Buffer.from(read(srcPath)))
      success()
    },
    readFile({ filePath, position, length, success }) {
      const chunk = read(filePath).subarray(position, position + length)
      success({ data: Uint8Array.from(chunk).buffer })
    }
  }
}

module.exports = { fakeFiles, userDir, source, pdf, base }
