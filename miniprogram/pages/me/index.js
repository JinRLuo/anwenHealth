const store = require('../../services/store')
Page({
  data: { failed: false, trash: 0, pending: 0, saved: 0, visits: 0, size: '' },
  onShow() {
    try {
      const docs = store.listDocs()
      const trash = store.trashDocs()
      const bytes = docs.concat(trash).reduce((sum, doc) => sum + doc.size, 0)
      this.setData({
        failed: false, trash: trash.length, visits: store.listVisits().length,
        saved: docs.filter(d => d.status === 'ok').length,
        pending: docs.filter(d => d.status === 'todo').length,
        size: bytes < 1048576 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB'
      })
    } catch (_) { this.setData({ failed: true }) }
  },
  queue(e) {
    wx.navigateTo({ url: '/pages/queue/index?mode=' + e.currentTarget.dataset.mode })
  }
})
