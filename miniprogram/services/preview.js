const store = require('./store')
const { preview } = require('./intake')

const cache = new Map()
const inflight = new Map()
const maxEntries = 20

const keyOf = doc => doc && `${doc.id}:${doc.ext}:${doc.size}`

function cached(doc) {
  if (!doc || doc.status === 'trash') return ''
  if (!store.cloud) return store.pathFor(doc)
  const key = keyOf(doc)
  const path = cache.get(key)
  if (!path) return ''
  cache.delete(key)
  cache.set(key, path)
  return path
}

function evict(doc) {
  const key = keyOf(doc)
  if (key) cache.delete(key)
}

async function resolve(doc, { silent = false } = {}) {
  if (!doc || doc.status === 'trash') throw new Error('无法打开已移除的原件。')
  if (!store.cloud) return store.pathFor(doc)
  const hit = cached(doc)
  if (hit) return hit
  const key = keyOf(doc)
  let task = inflight.get(key)
  if (!task) {
    task = Promise.resolve().then(() => store.download(doc)).then(path => {
      if (cache.size >= maxEntries) cache.delete(cache.keys().next().value)
      cache.set(key, path)
      return path
    }).finally(() => inflight.delete(key))
    inflight.set(key, task)
  }
  if (!silent) wx.showLoading({ title: '读取原件…', mask: true })
  try { return await task } finally { if (!silent) wx.hideLoading() }
}

async function open(doc) {
  if (!doc || doc.status === 'trash') throw new Error('无法打开已移除的原件。')
  if (!store.cloud) return preview({ path: store.pathFor(doc), pdf: doc.ext === 'pdf' })
  const hadCache = Boolean(cached(doc))
  const path = await resolve(doc)
  try {
    return await preview({ path, pdf: doc.ext === 'pdf' })
  } catch (error) {
    if (!hadCache) throw error
    evict(doc)
    const fresh = await resolve(doc)
    return preview({ path: fresh, pdf: doc.ext === 'pdf' })
  }
}

module.exports = { open, resolve, cached, evict }
