const intake = require('../../services/intake')
const store = require('../../services/store')

Page({
  data: {
    sources: intake.sources,
    source: intake.sources[0],
    visit: '',
    consent: false,
    file: null,
    selecting: false,
    saving: false,
    error: '',
    blocked: false
  },

  onLoad(options) {
    const source = intake.sources.find(s => s.id === options.source) || intake.sources[0]
    this.setData({ source })
    this.visitId = options.visitId || ''
    if (this.visitId) {
      try {
        const visit = store.getVisit(this.visitId)
        if (!visit) throw new Error('未找到此次就诊，请返回后重新选择。')
        this.setData({ visit: intake.visitLabel(visit) })
      } catch (error) {
        this.setData({ blocked: true, error: error.message })
      }
    }
  },

  onUnload() {
    this.closed = true
  },

  changeSource(event) {
    const source = intake.sources[event.currentTarget.dataset.index]
    if (source) this.setData({ source, error: '' })
  },

  agree(event) {
    this.setData({ consent: event.detail.value.length > 0, error: '' })
  },

  cancel() {
    if (getCurrentPages().length > 1) wx.navigateBack()
    else wx.switchTab({ url: '/pages/home/index' })
  },

  async choose() {
    if (this.data.selecting || this.data.saving || this.data.blocked) return
    if (!this.data.consent) return wx.showToast({ icon: 'none', title: '请先确认是否同意' })
    this.setData({ selecting: true, error: '' })
    try {
      const file = await intake.choose(this.data.source.id)
      if (this.closed) return
      if (file) {
        this.setData({ file })
        wx.setNavigationBarTitle({ title: '确认保存' })
      } else if (!this.data.file) {
        this.cancel()
      }
    } catch (error) {
      if (!this.closed) this.setData({ error: error.message })
    } finally {
      if (!this.closed) this.setData({ selecting: false })
    }
  },

  async preview() {
    if (this.data.saving) return
    try {
      await intake.preview(this.data.file)
    } catch (error) {
      if (!this.closed) this.setData({ error: error.message })
    }
  },

  async save(event) {
    const { file, source, consent, selecting, saving, blocked } = this.data
    if (!file || !consent || selecting || saving || blocked) return
    const later = event.currentTarget.dataset.action === 'later'
    this.setData({ saving: true, error: '' })
    try {
      const { doc, duplicate } = await store.importFile({
        path: file.path, name: file.name, source: source.label, visitId: this.visitId
      })
      if (this.closed) return
      if (duplicate) {
        const deleted = doc.status === 'trash'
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
      } else {
        const queue = '/pages/queue/index' + (this.visitId ? '?visitId=' + this.visitId : '')
        this.next(later ? queue : '/pages/review/index?id=' + doc.id)
      }
    } catch (error) {
      if (!this.closed) this.setData({ error: error.message || '保存失败，请保留来源文件。' })
    } finally {
      if (!this.closed) this.setData({ saving: false })
    }
  },

  next(url) {
    wx.redirectTo({
      url,
      fail: () => this.setData({ error: '资料已在本机，请返回后在档案或待整理中查看。' })
    })
  }
})
