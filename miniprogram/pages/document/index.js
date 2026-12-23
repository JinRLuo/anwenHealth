const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const preview = require('../../services/preview')
const { describe } = require('../../services/dates')
const { showDetail, notify } = require('../../services/navigation')
const { documentTitle } = require('../../services/timeline')

Page({
  onShareAppMessage,
  data: { doc: null, imagePath: '', imageLoading: false, visit: null, others: [] },

  onLoad({ id }) { this.id = id; this.unloaded = false },
  onUnload() { this.unloaded = true },
  onShow() {
    try {
      const doc = store.getDoc(this.id)
      if (!doc) throw new Error()
      const visit = doc.visitId ? store.getVisit(doc.visitId) : null
      const others = !visit || doc.status !== 'ok' ? [] : store.listDocs()
        .filter(d => d.id !== doc.id && d.status === 'ok' && d.visitId === visit.id)
        .map(d => ({ id: d.id, title: documentTitle(d), type: d.type, date: d.date }))
        .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'))
      const isImage = doc.ext !== 'pdf'
      const initialImage = isImage ? preview.cached(doc) : ''
      const shouldLoad = isImage && !initialImage && Boolean(store.cloud)
      this.setData({
        doc, visit, others, visitLabel: visit ? describe(visit) : '',
        imagePath: initialImage, imageLoading: shouldLoad,
        size: doc.size < 1048576 ? Math.ceil(doc.size / 1024) + ' KB' : (doc.size / 1048576).toFixed(1) + ' MB'
      })
      if (shouldLoad) this.loadImage(doc)
    } catch (_) { this.setData({ doc: null, imagePath: '', imageLoading: false, others: [], visit: null }) }
  },

  async loadImage(doc) {
    try {
      const path = await preview.resolve(doc, { silent: true })
      if (!this.unloaded && this.id === doc.id) this.setData({ imagePath: path, imageLoading: false })
    } catch (_) {
      if (!this.unloaded && this.id === doc.id) this.setData({ imageLoading: false })
    }
  },

  original() { preview.open(this.data.doc).catch(notify) },
  imageError() {
    preview.evict(this.data.doc)
    this.setData({ imagePath: '' })
  },
  review() { wx.navigateTo({ url: '/pages/review/index?id=' + this.id }) },
  visit() {
    if (this.data.visit) showDetail('visit', this.data.visit.id)
    else this.review()
  },
  open(e) { showDetail('document', e.currentTarget.dataset.id, true) },

  remove() {
    wx.showModal({
      title: '移入最近删除？',
      content: '这份资料将从就诊和搜索结果里移除。可在「我的 → 最近删除」中恢复。',
      confirmText: '移入', confirmColor: '#b63f34',
      success: async res => {
        if (!res.confirm) return
        try {
          await store.removeDoc(this.id)
          if (getCurrentPages().length > 1) wx.navigateBack()
          else wx.switchTab({ url: '/pages/home/index' })
        } catch (error) { notify(error) }
      }
    })
  }
})
