const store = require('../../services/store')
const { buildTimeline } = require('../../services/timeline')

Page({
  data: {
    actions: [
      { source: 'chat', name: '微信聊天', icon: 'messages-square' },
      { source: 'camera', name: '拍照', icon: 'camera' },
      { source: 'album', name: '相册', icon: 'image' }
    ],
    recent: [], pending: 0, unlinked: 0, failed: false
  },

  onShow() {
    try {
      const docs = store.listDocs()
      const recent = buildTimeline(store.listVisits(), docs).slice(0, 2)
      this.setData({
        recent, failed: false,
        pending: docs.filter(d => d.status === 'todo').length,
        unlinked: docs.filter(d => d.status === 'ok' && !d.visitId).length
      })
    } catch (_) {
      this.setData({ recent: [], pending: 0, unlinked: 0, failed: true })
    }
  },

  archive(e) {
    getApp().globalData.archiveIntent = e.currentTarget.dataset.intent
    wx.switchTab({ url: '/pages/archive/index' })
  },

  add(e) {
    wx.navigateTo({ url: '/pages/import/index?source=' + e.currentTarget.dataset.source })
  },

  createVisit() {
    wx.navigateTo({ url: '/pages/visit-edit/index' })
  },

  pending() {
    wx.navigateTo({ url: '/pages/queue/index' })
  }
})
