const intake = require('../../services/intake')
const store = require('../../services/store')
const { fileLimit } = require('../../services/storage-limits')
const { onShareAppMessage } = require('../../services/share')

Page({
  onShareAppMessage,
  data: {
    sources: intake.sources,
    fileLimit,
    visit: '',
    phase: 'idle',
    error: '',
    file: null
  },

  onLoad(options) {
    this.visitId = options.visitId || ''
    if (this.visitId) {
      try {
        const visit = store.getVisit(this.visitId)
        if (!visit) throw new Error('未找到此次就诊，请返回后重新选择。')
        this.setData({ visit: intake.visitLabel(visit) })
      } catch (error) {
        this.setData({ phase: 'blocked', error: error.message })
        return
      }
    }
    this.initialSource = intake.sources.find(s => s.id === options.source)
    if (this.initialSource) this.setData({ phase: 'opening' })
  },

  // 从首页进入时已选好来源。只在首次就绪时打开，避免从微信选择器返回后再次弹出。
  onReady() {
    if (this.data.phase === 'opening') return this.pick(this.initialSource, true)
  },

  onUnload() {
    this.closed = true
    this.pending = null
  },

  back() {
    if (getCurrentPages().length > 1) wx.navigateBack()
    else wx.switchTab({ url: '/pages/home/index' })
  },

  choose(event) {
    if (this.data.phase !== 'idle' && this.data.phase !== 'retry') return
    const source = intake.sources.find(s => s.id === event.currentTarget.dataset.source)
    if (source) return this.pick(source, false)
  },

  async pick(source, fromHome) {
    if (this.closed) return
    this.setData({ phase: 'picking' })
    try {
      const file = await intake.choose(source.id)
      if (this.closed) return
      if (!file) {
        if (fromHome) return this.back()
        this.setData({ phase: this.pending ? 'retry' : 'idle' })
        return
      }
      const { path, name, title, sizeText, pdf } = file
      this.pending = { path, name, source: source.label, visitId: this.visitId }
      this.setData({ file: { title, sizeText, pdf } })
      return this.upload()
    } catch (error) {
      if (!this.closed) {
        this.pending = null
        this.setData({ phase: 'idle', file: null, error: error.message })
      }
    }
  },

  retry() {
    if (this.data.phase === 'retry') return this.upload()
  },

  async upload() {
    if (this.closed || !this.pending || this.data.phase === 'uploading') return
    this.setData({ phase: 'uploading', error: '' })
    let result
    try {
      result = await store.importFile(this.pending)
    } catch (error) {
      if (this.closed) return
      if (error.code === 'UPLOAD_LIMIT') {
        this.pending = null
        this.setData({ phase: 'idle', file: null, error: error.message })
      } else {
        this.setData({ phase: 'retry', error: error.message || '上传失败，请重试。' })
      }
      return
    }
    if (this.closed) return
    this.pending = null
    const { doc, duplicate } = result
    if (!duplicate) return this.next('/pages/review/index?id=' + doc.id)

    const deleted = doc.status === 'trash'
    this.setData({ phase: 'idle', file: null })
    wx.showModal({
      title: deleted ? '这份资料已移入最近删除' : '这份资料已保存',
      content: deleted ? '可以在最近删除里恢复，再修改归属。' : '已保留原有资料和就诊归属。可在已有资料中修改。',
      confirmText: deleted ? '去恢复' : '去查看',
      confirmColor: '#007769',
      success: result => {
        if (!result.confirm || this.closed) return
        this.next(deleted ? '/pages/queue/index?mode=trash' : '/pages/document/index?id=' + doc.id)
      }
    })
  },

  next(url) {
    this.setData({ phase: 'done' })
    wx.redirectTo({
      url,
      fail: () => {
        if (!this.closed) this.setData({ phase: 'blocked', error: '请返回后在档案、待整理或最近删除中查看已有资料。' })
      }
    })
  }
})
