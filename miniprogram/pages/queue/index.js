const store = require('../../services/store')
const { notify, showDetail } = require('../../services/navigation')

Page({
  data: { trash: false, rows: [], failed: false },
  onLoad(options) {
    this.visitId = options.visitId || ''
    if (options.mode === 'trash') {
      this.setData({ trash: true })
      wx.setNavigationBarTitle({ title: '最近删除' })
    }
  },
  onShow() {
    try {
      const trash = this.data.trash
      const docs = trash ? store.trashDocs() : store.listDocs().filter(doc =>
        doc.status === 'todo' && (!this.visitId || doc.visitId === this.visitId))
      const key = trash ? 'deletedAt' : 'createdAt'
      this.setData({
        failed: false,
        rows: docs.sort((a, b) => b[key] - a[key]).map(doc => ({
          id: doc.id, name: doc.title || doc.name, source: doc.source, ext: doc.ext.toUpperCase()
        }))
      })
    } catch (_) { this.setData({ rows: [], failed: true }) }
  },
  open(e) { showDetail('document', e.currentTarget.dataset.id) },
  restore(e) {
    try {
      store.restoreDoc(e.currentTarget.dataset.id)
      this.onShow()
      wx.showToast({ title: '已恢复' })
    } catch (error) { notify(error) }
  },
  purge(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '永久删除这份资料？',
      content: '将删除这份资料在小程序内的原件和整理信息。操作无法撤销。',
      confirmText: '永久删除', confirmColor: '#b63f34',
      success: res => {
        if (!res.confirm) return
        try {
          store.purgeDoc(id)
          this.onShow()
          wx.showToast({ title: '已删除' })
        } catch (error) { notify(error) }
      }
    })
  },
  archive() {
    getApp().globalData.archiveIntent = 'timeline'
    wx.switchTab({ url: '/pages/archive/index' })
  }
})
