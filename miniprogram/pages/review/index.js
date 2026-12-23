const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { today } = require('../../services/dates')
const { showDetail, notify } = require('../../services/navigation')
const { open } = require('../../services/preview')
const intake = require('../../services/intake')

Page({
  onShareAppMessage,
  data: {
    ready: false, editing: false, error: '', imagePath: '', name: '',
    types: intake.docTypes, typeIndex: 0, unspecified: intake.unspecified,
    form: {}, visitOptions: [], visitMode: '', visitKind: '', autoFields: {}, autoCount: 0,
    recognizing: false, recognizedText: '', showText: false, suggestions: [], ocrError: '',
    orgMissing: false
  },

  onLoad(options) {
    try {
      const doc = store.getDoc(options.id)
      if (!doc || doc.status === 'trash') throw new Error('未找到资料，请返回后重试。')
      this.doc = doc
      this.visits = store.listVisits()
      const editing = doc.status === 'ok'
      const form = {
        title: doc.title, type: doc.type, org: doc.org, dept: doc.dept, examName: doc.examName || '',
        date: doc.date, dateUnknown: !!doc.dateUnknown, visitId: doc.visitId
      }
      const visitKind = intake.visitKinds.includes(doc.visitKind) ? doc.visitKind : ''
      const autoFields = {}
      if (!editing && Array.isArray(doc.autoKeys)) {
        for (const key of doc.autoKeys) autoFields[key] = true
      }
      // 从就诊详情导入或已手选的归属优先。兼容早期只有识别标记的草稿。
      const mode = doc.visitMode || (doc.visitId ? 'manual' : Object.keys(autoFields).length ? 'auto' : '')
      const { visitId, ...context } = intake.reviewContext({ ...form, visitKind }, this.visits, mode)
      form.visitId = visitId
      this.typeChosen = editing || !!doc.typeChosen || (doc.type !== '其他' && !autoFields.type)
      this.setData({
        ready: true, editing, cloud: !!store.cloud, isImage: doc.ext !== 'pdf', name: doc.name, form, visitKind, today: today(),
        autoFields, autoCount: Object.keys(autoFields).length,
        imagePath: doc.ext === 'pdf' ? '' : store.pathFor(doc),
        typeIndex: intake.docTypes.indexOf(doc.type),
        visitOptions: intake.visitOptions(this.visits), ...context
      })
      if (editing) wx.setNavigationBarTitle({ title: '修改资料' })
      if (editing || !store.cloud) return
      // 批量导入已写入草稿，打开时只接收本批次的对照原文，不重复识别。
      const channel = this.getOpenerEventChannel && this.getOpenerEventChannel()
      if (channel && channel.on) channel.on('recognition', ({ recognition, error }) => {
        if (this.closed) return
        if (recognition) this.showRecognition(recognition)
        if (error) this.setData({ ocrError: error })
      })
      if ((options.auto === '1' || doc.ocrTask) && !doc.autoKeys && !doc.typeChosen &&
          !doc.title && !doc.org && !doc.dept && !doc.examName && !doc.date && !doc.dateUnknown) {
        return this.runRecognition(true)
      }
    } catch (error) {
      this.setData({ error: error.message })
    }
  },

  onHide() {
    this.cancelRecognition()
    this.saveDraft()
  },

  onUnload() {
    this.closed = true
    this.cancelRecognition()
    this.saveDraft()
  },

  saveDraft() {
    if (this.data.editing || !this.dirty || this.saving) return this.draftTask
    this.dirty = false
    this.draftTask = this.writeDraft()
    return this.draftTask
  },

  async writeDraft() {
    try {
      const payload = {
        id: this.doc.id, ...this.data.form, status: 'todo', visitMode: this.data.visitMode,
        autoKeys: Object.keys(this.data.autoFields), typeChosen: this.typeChosen
      }
      if (this.data.visitKind || this.doc.visitKind) payload.visitKind = this.data.visitKind
      await store.saveDoc(payload)
    } catch (error) {
      this.dirty = true
      wx.showToast({ icon: 'none', title: '本次草稿未保存' })
    }
  },

  preview() {
    open(this.doc).catch(notify)
  },

  update(changes, source = 'manual') {
    let visitKind = this.data.visitKind
    const hasVisitKind = 'visitKind' in changes
    if (hasVisitKind) {
      visitKind = intake.visitKinds.includes(changes.visitKind) ? changes.visitKind : ''
      const { visitKind: _, ...rest } = changes
      changes = rest
    }
    if ('type' in changes && !intake.isReport(changes.type)) changes = { ...changes, examName: '' }
    const form = { ...this.data.form, ...changes }
    this.dirty = true
    if ('type' in changes) this.typeChosen = source === 'manual'
    const patch = { error: '' }
    if (hasVisitKind) patch.visitKind = visitKind
    const autoFields = { ...this.data.autoFields }
    for (const key of Object.keys(changes)) {
      patch['form.' + key] = form[key]
      if (source !== 'ocr' && this.ocrJob && this.ocrJob.edited) this.ocrJob.edited.add(key)
      if (source === 'ocr' && form[key]) autoFields[key] = true
      else delete autoFields[key]
    }
    if (source === 'ocr' && 'date' in changes) patch['form.dateUnknown'] = false
    patch.autoFields = autoFields
    patch.autoCount = Object.keys(autoFields).length
    if ('type' in changes) patch.typeIndex = intake.docTypes.indexOf(form.type)
    let mode = this.data.visitMode
    if ('visitId' in changes) mode = source === 'auto' ? 'auto' : 'manual'
    if (source === 'ocr' && !mode) mode = 'auto'
    if (hasVisitKind || mode !== this.data.visitMode || ['org', 'dept', 'date', 'visitId'].some(key => key in changes)) {
      const { visitId, ...context } = intake.reviewContext({ ...form, visitKind }, this.visits, mode)
      Object.assign(patch, context, { 'form.visitId': visitId })
    }
    this.setData(patch)
  },

  input(event) {
    this.update({ [event.currentTarget.dataset.key]: event.detail.value })
  },

  selectType(event) {
    this.update({ type: intake.docTypes[event.detail.value] })
  },

  selectDate(event) {
    this.update({ date: event.detail.value, dateUnknown: false })
  },

  toggleUnknown(event) {
    const key = event.currentTarget.dataset.key
    if (key === 'date') {
      this.update({ date: '', dateUnknown: !this.data.form.dateUnknown })
    } else {
      const current = this.data.form[key]
      this.update({ [key]: current === intake.unspecified ? '' : intake.unspecified })
    }
  },

  selectVisit(event) {
    const index = Number(event.detail.value)
    const visit = this.visits[index - 2]
    this.update({ visitId: visit ? visit.id : '' }, index === 1 ? 'auto' : 'manual')
  },

  useCandidate() {
    if (this.data.candidateId) this.update({ visitId: this.data.candidateId })
  },

  useVisitFields() {
    const { form } = this.data
    const visit = this.visits.find(v => v.id === form.visitId)
    if (!visit) return
    const changes = {}
    if (!form.org && visit.org) changes.org = visit.org
    if (!form.dept && visit.dept) changes.dept = visit.dept
    if (Object.keys(changes).length) this.update(changes)
  },

  newVisit() {
    wx.navigateTo({
      url: '/pages/visit-edit/index?pick=1',
      events: {
        picked: visit => {
          this.visits.unshift(visit)
          this.setData({ visitOptions: intake.visitOptions(this.visits) })
          this.update({ visitId: visit.id })
        }
      },
      fail: () => notify(new Error('无法打开就诊记录，请先保存资料。'))
    })
  },

  showRecognition({ text, suggestions }) {
    // 超长原文不一次性传入视图层，所有页面的字段仍然参与核对。
    const recognizedText = text.length > 180000 ? text.slice(0, 180000) + '\n…其余内容请查看原件。' : text
    this.setData({
      recognizedText, showText: false, suggestions,
      orgMissing: !suggestions.some(item => item.key === 'org')
    })
  },

  recognize() {
    return this.runRecognition(false)
  },

  async runRecognition(automatic) {
    if (!store.cloud || !this.data.ready || this.data.recognizing || this.saving || this.closed) return
    const job = this.ocrJob = { edited: automatic ? new Set() : null, taskId: this.doc.ocrTask }
    this.setData({ recognizing: true, ocrError: '' })
    try {
      const { text, fields } = await store.recognize(this.doc.id, job)
      if (this.ocrJob !== job) return
      const suggestions = intake.suggestions(fields, this.data.form.type)
      // 自动识别期间可以先填表。主动重新识别才覆盖手填值。
      const changes = {}
      for (const { key, value } of suggestions) {
        if (job.edited && job.edited.has(key)) continue
        if (key === 'examName' && !intake.isReport(changes.type || this.data.form.type)) continue
        if (this.data.form[key] !== value) changes[key] = value
      }
      const nextKind = typeof fields.visitKind === 'string' && intake.visitKinds.includes(fields.visitKind)
        ? fields.visitKind : ''
      if ((nextKind || !automatic) && this.data.visitKind !== nextKind) changes.visitKind = nextKind
      this.showRecognition({ text, suggestions })
      if (Object.keys(changes).length || (suggestions.length && !this.data.visitMode)) {
        this.update(changes, 'ocr')
        if (automatic) await this.saveDraft()
      }
    } catch (error) {
      if (this.ocrJob === job) this.setData({ ocrError: error.message || '识别失败，可手工整理。' })
    } finally {
      if (!job.cancelled && job.taskId) delete this.doc.ocrTask
      if (this.ocrJob === job) {
        this.ocrJob = null
        this.setData({ recognizing: false })
      }
    }
  },

  cancelRecognition(event) {
    if (!this.ocrJob) return
    // Leaving the page stops polling only. An explicit tap also cancels the server task.
    if (event && this.ocrJob.taskId) {
      store.cancelOcr(this.doc.id, this.ocrJob.taskId).then(() => {
        delete this.doc.ocrTask
      }).catch(() => {
        if (!this.closed) this.setData({ ocrError: '未能确认取消，后台任务可能继续。' })
      })
    }
    this.ocrJob.cancelled = true
    if (this.ocrJob.task) this.ocrJob.task.abort()
    this.ocrJob = null
    if (!this.closed) this.setData({ recognizing: false })
  },

  toggleText() {
    this.setData({ showText: !this.data.showText })
  },

  clearAutoFields() {
    const changes = {}
    for (const key of Object.keys(this.data.autoFields)) {
      changes[key] = key === 'type' ? '其他' : ''
    }
    // 人工改过的项目依赖报告类型，清除其余自动值时一并保留。
    if (changes.type && this.data.form.examName && !this.data.autoFields.examName) changes.type = this.data.form.type
    if (this.data.visitKind) changes.visitKind = ''
    this.update(changes, 'clear')
  },

  async later() {
    if (this.saving) return
    this.cancelRecognition()
    if (this.data.editing) {
      wx.navigateBack()
      return
    }
    if (this.leaving) return
    this.leaving = true
    await this.saveDraft()
    this.leaving = false
    if (this.dirty || this.closed || this.saving) return
    const pages = getCurrentPages()
    if (pages.length > 1) wx.navigateBack()
    else wx.redirectTo({ url: '/pages/queue/index' })
    wx.showToast({ icon: 'none', title: '已存入待整理' })
  },

  async finish() {
    if (this.saving || this.leaving || this.closed || !this.data.ready) return
    try {
      this.cancelRecognition()
      this.saving = true
      if (store.cloud) wx.showLoading({ title: '保存中…', mask: true })
      const payload = { id: this.doc.id, ...this.data.form, status: 'ok', visitMode: this.data.visitMode }
      if (this.data.visitKind) payload.visitKind = this.data.visitKind
      const doc = await store.saveDoc(payload)
      this.dirty = false
      if (!this.closed) showDetail('document', doc.id, true)
    } catch (error) {
      this.saving = false
      notify(error)
    } finally {
      if (store.cloud) wx.hideLoading()
    }
  }
})
