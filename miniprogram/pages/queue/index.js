const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { notify, showDetail } = require('../../services/navigation')
const { documentTitle } = require('../../services/timeline')

Page({
  onShareAppMessage,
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
          id: doc.id, name: documentTitle(doc), source: doc.source, ext: doc.ext.toUpperCase()
        }))
      })
    } catch (_) { this.setData({ rows: [], failed: true }) }
  },
  open(e) { showDetail('document', e.currentTarget.dataset.id) },
  async restore(e) {
    try {
      await store.restoreDoc(e.currentTarget.dataset.id)
      this.onShow()
      wx.showToast({ title: '已恢复' })
    } catch (error) { notify(error) }
  },
  purge(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '永久删除这份资料？',
      content: '将移除当前账号的记录并安排清除原件，无法撤销。本机旧副本和来源文件不受影响。',
      confirmText: '永久删除', confirmColor: '#b63f34',
      success: async res => {
        if (!res.confirm) return
        try {
          await store.purgeDoc(id)
          this.onShow()
          wx.showToast({ title: '已移除' })
        } catch (error) { notify(error) }
      }
    })
  },
  archive() {
    getApp().globalData.archiveIntent = 'timeline'
    wx.switchTab({ url: '/pages/archive/index' })
  }
})
