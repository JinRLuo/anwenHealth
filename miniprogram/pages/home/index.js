const { openTab, entry } = require('../../services/cloud-entry')
const store = require('../../services/store')
const { sources, batchLimit } = require('../../services/intake')
const { buildTimeline } = require('../../services/timeline')
const { onShareAppMessage, onShareTimeline } = require('../../services/share')

Page({
  ...entry,
  onShareAppMessage,
  onShareTimeline,

  data: {
    timelinePreview: false, cloud: false,
    sources, batchLimit,
    recent: [], pending: 0, unlinked: 0, failed: false
  },

  onShow() {
    this.adding = false
    const { timelinePreview } = getApp().globalData
    if (timelinePreview) {
      this.loadingArchive = null
      this.setData({ timelinePreview: true })
      return
    }
    this.setData({ timelinePreview: false })
    return openTab(this, () => {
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
    })
  },

  archive(e) {
    getApp().globalData.archiveIntent = e.currentTarget.dataset.intent
    wx.switchTab({ url: '/pages/archive/index' })
  },

  add(e) {
    if (this.adding) return
    this.adding = true
    wx.navigateTo({
      url: '/pages/import/index?source=' + e.currentTarget.dataset.source,
      fail: () => {
        this.adding = false
        wx.showToast({ icon: 'none', title: '无法打开，请重试' })
      }
    })
  },

  createVisit() {
    wx.navigateTo({ url: '/pages/visit-edit/index' })
  },

  pending() {
    wx.navigateTo({ url: '/pages/queue/index' })
  }
})
