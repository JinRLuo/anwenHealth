const store = require('./store')
const { preview } = require('./intake')

async function open(doc) {
  if (!doc || doc.status === 'trash') throw new Error('无法打开已移除的原件。')
  let path
  if (store.cloud) {
    wx.showLoading({ title: '读取原件…', mask: true })
    try { path = await store.download(doc) } finally { wx.hideLoading() }
  } else {
    path = store.pathFor(doc)
  }
  return preview({ path, pdf: doc.ext === 'pdf' })
}

module.exports = { open }
