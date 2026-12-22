// Only this module touches the app's private directory. File names never
// incorporate user-provided strings. Keep the original separate from the index.
const directory = 'anwen-v1'
const root = () => wx.env.USER_DATA_PATH + '/' + directory
const fs = () => wx.getFileSystemManager()
const indexName = revision => 'index-' + revision + '.json'
const indexPattern = /^index-[1-9]\d*\.json$/
const originalPattern = /^d[1-9]\d*\.(pdf|jpg|png)$/
let current

function originalName(doc) {
  const name = doc.id + '.' + doc.ext
  if (!originalPattern.test(name)) throw new Error('原件信息有误。')
  return name
}

function pathFor(doc) {
  return root() + '/' + originalName(doc)
}

function discard(path) {
  try { fs().unlinkSync(path) } catch (_) {
    // Retry cleanup at the next cold start. A failed cleanup must never undo
    // a published snapshot or remove a file referenced by it.
  }
}

// Write a new generation before releasing the last one. renameSync only
// targets a fresh name, even on clients that prohibit replacing an existing file.
function commit(data) {
  const revision = current ? current.revision + 1 : 1
  const next = { ...data, revision }
  const tmp = root() + '/pending'
  try {
    fs().writeFileSync(tmp, JSON.stringify(next), 'utf8')
    fs().renameSync(tmp, root() + '/' + indexName(revision))
  } catch (_) {
    discard(tmp)
    throw new Error('未能写入本机档案，请检查可用空间后重试。')
  }
  const previous = current
  current = next
  if (previous) discard(root() + '/' + indexName(previous.revision))
}

function load(readOnly = false) {
  if (current) return current
  try {
    if (!fs().readdirSync(wx.env.USER_DATA_PATH).includes(directory)) {
      if (readOnly) return null
      fs().mkdirSync(root())
    }
    const names = fs().readdirSync(root())
    const generations = names.filter(n => indexPattern.test(n))
    const latest = generations.sort((a, b) => b.length - a.length || b.localeCompare(a))[0]
    if (!latest) {
      if (names.some(n => originalPattern.test(n))) throw new Error()
      if (readOnly) return null
      commit({ visits: [], docs: [] })
      return current
    }
    const snapshot = JSON.parse(fs().readFileSync(root() + '/' + latest, 'utf8'))
    if (indexName(snapshot.revision) !== latest || !Number.isSafeInteger(snapshot.revision)
      || !Array.isArray(snapshot.visits) || !Array.isArray(snapshot.docs)) throw new Error()
    const visitIds = new Set(snapshot.visits.map(v => v.id))
    const docIds = new Set(snapshot.docs.map(d => d.id))
    if (visitIds.size !== snapshot.visits.length || docIds.size !== snapshot.docs.length
      || snapshot.visits.some(v => !/^v[1-9]\d*$/.test(v.id))
      || snapshot.docs.some(d => !['todo', 'ok', 'trash'].includes(d.status)
        || (d.visitId && !visitIds.has(d.visitId)))) throw new Error()
    const referenced = new Set(snapshot.docs.map(originalName))
    // Migration must never sweep, rewrite or create legacy files.
    if (readOnly) return snapshot
    // A killed import may have left an unpublished copy. Only sweep files
    // belonging to our namespace after validating the latest index.
    names.forEach(name => {
      if (name === 'pending' || (name !== latest && indexPattern.test(name))
        || (originalPattern.test(name) && !referenced.has(name))) discard(root() + '/' + name)
    })
    current = snapshot
    return current
  } catch (_) {
    throw new Error('本机档案无法读取，请检查可用空间，保留数据后重试。')
  }
}

function inspect(path) {
  let size, header
  try {
    size = fs().statSync(path).size
    if (!Number.isSafeInteger(size) || size < 8) throw new Error()
    header = fs().readFileSync(path, 'hex', 0, 8).toLowerCase()
  } catch (_) {
    throw new Error('文件无法读取，请重新选择原件。')
  }
  if (header.startsWith('255044462d')) return { ext: 'pdf', size }
  if (header.startsWith('ffd8ff')) return { ext: 'jpg', size }
  if (header === '89504e470d0a1a0a') return { ext: 'png', size }
  throw new Error('当前仅支持 PDF、JPG 和 PNG 格式。')
}

function readChunk(filePath, position, length) {
  return new Promise((resolve, reject) => {
    fs().readFile({ filePath, position, length, success: res => resolve(res.data), fail: reject })
  })
}

// Compare bytes in bounded chunks, not filenames, timestamps or a weak hash.
async function matches(path, doc) {
  const stored = pathFor(doc)
  try {
    if (fs().statSync(stored).size !== doc.size) return false
    const chunkSize = 256 * 1024
    for (let offset = 0; offset < doc.size; offset += chunkSize) {
      const n = Math.min(chunkSize, doc.size - offset)
      const chunks = await Promise.all([readChunk(path, offset, n), readChunk(stored, offset, n)])
      const a = new Uint8Array(chunks[0])
      const b = new Uint8Array(chunks[1])
      if (a.length !== n || b.length !== n) return false
      for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false
    }
    return true
  } catch (_) {
    return false
  }
}

async function copy(path, doc) {
  try {
    await new Promise((resolve, reject) => fs().copyFile({
      srcPath: path, destPath: pathFor(doc), success: resolve, fail: reject
    }))
  } catch (_) {
    throw new Error('未能保存原件，请检查文件和本机可用空间。')
  }
  if (!await matches(path, doc)) throw new Error('原件校验失败，请重新选择文件。')
}

function purge(doc) {
  const before = load()
  commit({ ...before, docs: before.docs.filter(d => d.id !== doc.id) })
  try {
    const names = fs().readdirSync(root())
    // An earlier cleanup may have failed. Do not report permanent deletion
    // while a previous snapshot still contains the document's metadata.
    for (const name of names) {
      if (name === 'pending' || (indexPattern.test(name) && name !== indexName(current.revision))) {
        fs().unlinkSync(root() + '/' + name)
      }
    }
    if (names.includes(originalName(doc))) fs().unlinkSync(pathFor(doc))
  } catch (_) {
    // If the file is busy, put it back in the trash so the user can retry.
    commit(before)
    throw new Error('未能删除原件，请关闭预览后重试。')
  }
}

module.exports = { load, commit, inspect, pathFor, matches, copy, discard, purge }
