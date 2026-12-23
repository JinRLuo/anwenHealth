const intake = require('../../services/intake')
const store = require('../../services/store')
const { documentTitle } = require('../../services/timeline')
const { fileLimit } = require('../../services/storage-limits')
const { onShareAppMessage } = require('../../services/share')

Page({
  onShareAppMessage,
  data: {
    cloud: false, backgroundOcr: false,
    sources: intake.sources,
    batchLimit: intake.batchLimit, fileLimit,
    visit: '', phase: 'idle', error: '', file: null,
    rows: [], batchSize: 0, saved: 0, retryCount: 0, recognizing: false
  },

  onLoad(options) {
    this.visitId = options.visitId || ''
    this.setData({ cloud: Boolean(store.cloud), backgroundOcr: Boolean(store.supportsBackgroundOcr && store.supportsBackgroundOcr()) })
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

  onShow() {
    if (!this.opened) return
    this.opened = false
    for (const item of this.items) {
      if (item.state !== 'saved') continue
      const doc = store.getDoc(item.doc.id)
      if (doc && doc.updatedAt !== item.doc.updatedAt) {
        item.error = ''
        item.recognition = null
      }
      item.doc = doc || { ...item.doc, status: 'trash' }
    }
    this.renderBatch()
  },

  onUnload() {
    this.closed = true
    this.skipRecognition()
    this.items = null
  },

  back() {
    if (getCurrentPages().length > 1) wx.navigateBack()
    else wx.switchTab({ url: '/pages/home/index' })
  },

  choose(event) {
    if (!['idle', 'retry', 'complete'].includes(this.data.phase)) return
    const source = intake.sources.find(s => s.id === event.currentTarget.dataset.source)
    if (source) return this.pick(source, false)
  },

  async pick(source, fromHome) {
    if (this.closed) return
    const previous = this.data.phase
    this.setData({ phase: 'picking' })
    let files
    try {
      files = await intake.choose(source.id)
    } catch (error) {
      if (!this.closed) this.setData({ phase: fromHome ? 'idle' : previous, error: error.message })
      return
    }
    if (this.closed) return
    if (!files) {
      if (fromHome) return this.back()
      this.setData({ phase: previous })
      return
    }
    this.items = files.map(file => ({
      file, source: source.label, state: file.error ? 'invalid' : 'waiting', error: file.error || ''
    }))
    const { title, sizeText, pdf, error } = files[0]
    const single = files.length === 1
    this.setData({
      file: single && !error ? { title, sizeText, pdf } : null,
      batchSize: files.length, rows: [], saved: 0, retryCount: 0, error: ''
    })
    if (single && error) return this.setData({ phase: 'idle', error })
    return this.upload()
  },

  retry() {
    if (this.data.phase === 'retry' || (this.data.phase === 'complete' && this.data.retryCount)) {
      return this.upload()
    }
  },

  async upload() {
    if (this.closed || !this.items || this.data.phase === 'uploading') return
    this.setData({ phase: 'uploading', error: '' })
    this.skipAI = false
    this.cancelPending = false
    const single = this.items.length === 1
    // 新服务在保存时排队，旧服务仍逐份发起识别。草稿写入由 store 排队。
    let recognition = Promise.resolve()
    for (const item of this.items) {
      if (this.closed) return
      if (item.state !== 'waiting' && item.state !== 'retry') continue
      item.state = 'uploading'
      item.error = ''
      if (!single) this.renderBatch()
      let result
      try {
        const { path, name } = item.file
        const upload = { path, name, source: item.source, visitId: this.visitId }
        if (this.data.backgroundOcr && !this.skipAI) upload.autoOcr = true
        result = await store.importFile(upload)
      } catch (error) {
        if (this.closed) return
        item.state = error.code === 'UPLOAD_LIMIT' ? 'invalid' : 'retry'
        item.error = error.message || '上传失败，请重试。'
        if (single) {
          const retry = item.state === 'retry'
          this.setData({ phase: retry ? 'retry' : 'idle', file: retry ? this.data.file : null, error: item.error })
          return
        }
        continue
      }
      const { doc, duplicate } = result
      item.taskId = result.ocrTask
      if (item.taskId && this.cancelPending) this.cancelTask(doc.id, item.taskId)
      if (this.closed) return
      const auto = !duplicate && doc.status === 'todo' && Boolean(store.cloud) && !this.skipAI
      if (single) {
        if (duplicate) return this.showDuplicate(doc)
        return this.next('/pages/review/index?id=' + doc.id + (auto ? '&auto=1' : ''))
      }
      item.doc = doc
      item.duplicate = duplicate
      item.state = 'saved'
      if (auto) {
        item.state = 'queued'
        recognition = recognition.then(() => this.recognizeItem(item))
      }
      this.renderBatch()
    }
    await recognition
    if (!this.closed) this.renderBatch('complete')
  },

  async recognizeItem(item) {
    if (this.closed) return
    item.state = 'saved'
    if (this.skipAI) return
    const job = this.ocrJob = { taskId: item.taskId }
    item.state = 'recognizing'
    this.renderBatch()
    try {
      const { id, visitId, type } = item.doc
      const { text, fields } = await store.recognize(id, job)
      if (this.closed || job.cancelled) return
      const suggestions = intake.suggestions(fields, type)
      // 全文仅供本批次核对，不放入列表数据、导航参数或草稿。
      item.recognition = { text, suggestions }
      if (!suggestions.length && !fields.visitKind) return
      const changes = {}
      for (const { key, value } of suggestions) changes[key] = value
      const draft = {
        id, ...changes, status: 'todo', autoKeys: Object.keys(changes),
        visitId, visitMode: visitId ? 'manual' : 'auto'
      }
      if (fields.visitKind) draft.visitKind = fields.visitKind
      item.doc = await store.saveDoc(draft)
    } catch (error) {
      if (!job.cancelled) {
        item.error = item.recognition ? '原件已保存，自动填入的草稿未保存。' : error.message || '识别失败，可手动填写。'
      }
    } finally {
      this.ocrJob = null
      item.state = 'saved'
      if (!this.closed) this.renderBatch()
    }
  },

  cancelTask(id, taskId) {
    store.cancelOcr(id, taskId).catch(() => {
      if (!this.closed) this.setData({ error: '未能确认取消，后台任务可能继续。' })
    })
  },

  skipRecognition() {
    this.skipAI = true
    if (!this.closed) {
      this.cancelPending = true
      for (const item of this.items || []) {
        if (item.taskId && ['queued', 'recognizing'].includes(item.state)) this.cancelTask(item.doc.id, item.taskId)
      }
    }
    if (this.ocrJob) {
      this.ocrJob.cancelled = true
      if (this.ocrJob.task) this.ocrJob.task.abort()
    }
    if (!this.closed) this.renderBatch()
  },

  renderBatch(phase = this.data.phase) {
    const labels = {
      waiting: '等待上传', uploading: '正在上传…', retry: '上传失败', invalid: '未上传',
      queued: this.skipAI ? '待核对' : '等待识别', recognizing: this.skipAI ? '待核对' : 'AI 正在识别…'
    }
    const rows = this.items.map(({ file, state, error, doc, duplicate, recognition }, index) => {
      let label = labels[state]
      if (doc) {
        if (doc.status === 'trash') label = '在最近删除中'
        else if (duplicate) label = '已存在，未重复添加'
        else if (doc.status === 'ok') label = '已归档'
        else if (state === 'saved') {
          if (error) label = '已保存，待手动核对'
          else if (doc.autoKeys && doc.autoKeys.length) label = '已自动填入 ' + doc.autoKeys.length + ' 项'
          else if (recognition && !recognition.suggestions.length) label = '未识别到字段，待手填'
          else label = '待核对'
        }
      }
      const title = doc && (doc.title || doc.examName) ? documentTitle(doc) : file.title
      const detail = doc ? [file.name !== title && file.name, doc.date].filter(Boolean).join(' · ') : ''
      return {
        index, title, detail, pdf: doc ? doc.ext === 'pdf' : !!file.pdf, label, error,
        canOpen: state === 'saved' && (!duplicate || phase === 'complete')
      }
    })
    this.setData({
      phase, rows, saved: this.items.filter(item => item.doc && !item.duplicate).length,
      retryCount: this.items.filter(item => item.state === 'retry').length,
      recognizing: !this.skipAI && this.items.some(item => ['queued', 'recognizing'].includes(item.state))
    })
  },

  openItem(event) {
    const index = event.currentTarget.dataset.index
    if (this.opened || !this.data.rows[index] || !this.data.rows[index].canOpen) return
    const { doc, duplicate, recognition, error } = this.items[index]
    this.opened = true
    const review = !duplicate && doc.status === 'todo'
    const url = doc.status === 'trash' ? '/pages/queue/index?mode=trash'
      : '/pages/' + (review ? 'review' : 'document') + '/index?id=' + doc.id
    wx.navigateTo({
      url,
      success: ({ eventChannel }) => {
        if (review && (recognition || error)) eventChannel.emit('recognition', { recognition, error })
      },
      fail: () => {
        this.opened = false
        wx.showToast({ icon: 'none', title: '无法打开，请稍后重试' })
      }
    })
  },

  showDuplicate(doc) {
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
