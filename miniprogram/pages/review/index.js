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
    form: {}, visitOptions: [], visitMode: '', autoFields: {}, autoCount: 0,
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
        title: doc.title, type: doc.type, org: doc.org, dept: doc.dept,
        date: doc.date, dateUnknown: !!doc.dateUnknown, visitId: doc.visitId
      }
      const autoFields = {}
      if (!editing && Array.isArray(doc.autoKeys)) {
        for (const key of doc.autoKeys) autoFields[key] = true
      }
      // 从就诊详情导入或已手选的归属优先。兼容早期只有识别标记的草稿。
      const mode = doc.visitMode || (doc.visitId ? 'manual' : Object.keys(autoFields).length ? 'auto' : '')
      const { visitId, ...context } = intake.reviewContext(form, this.visits, mode)
      form.visitId = visitId
      this.typeChosen = editing || !!doc.typeChosen || (doc.type !== '其他' && !autoFields.type)
      this.setData({
        ready: true, editing, cloud: !!store.cloud, isImage: doc.ext !== 'pdf', name: doc.name, form, today: today(),
        autoFields, autoCount: Object.keys(autoFields).length,
        imagePath: doc.ext === 'pdf' ? '' : store.pathFor(doc),
        typeIndex: intake.docTypes.indexOf(doc.type),
        visitOptions: intake.visitOptions(this.visits), ...context
      })
      if (editing) wx.setNavigationBarTitle({ title: '修改资料' })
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
      await store.saveDoc({
        id: this.doc.id, ...this.data.form, status: 'todo', visitMode: this.data.visitMode,
        autoKeys: Object.keys(this.data.autoFields), typeChosen: this.typeChosen
      })
    } catch (error) {
      this.dirty = true
      wx.showToast({ icon: 'none', title: '本次草稿未保存' })
    }
  },

  preview() {
    open(this.doc).catch(notify)
  },

  update(changes, source = 'manual') {
    const form = { ...this.data.form, ...changes }
    this.dirty = true
    if ('type' in changes) this.typeChosen = source === 'manual'
    const patch = { error: '' }
    const autoFields = { ...this.data.autoFields }
    for (const key of Object.keys(changes)) {
      patch['form.' + key] = form[key]
      if (source === 'ocr') autoFields[key] = true
      else delete autoFields[key]
    }
    if (source === 'ocr' && 'date' in changes) patch['form.dateUnknown'] = false
    patch.autoFields = autoFields
    patch.autoCount = Object.keys(autoFields).length
    if ('type' in changes) patch.typeIndex = intake.docTypes.indexOf(form.type)
    let mode = this.data.visitMode
    if ('visitId' in changes) mode = source === 'auto' ? 'auto' : 'manual'
    if (source === 'ocr' && !mode) mode = 'auto'
    if (mode !== this.data.visitMode || ['org', 'dept', 'date', 'visitId'].some(key => key in changes)) {
      const { visitId, ...context } = intake.reviewContext(form, this.visits, mode)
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
    if (!form.org) changes.org = visit.org
    if (!form.dept) changes.dept = visit.dept
    this.update(changes)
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

  async recognize() {
    if (!store.cloud || !this.data.isImage || this.data.recognizing || this.saving) return
    const job = this.ocrJob = {}
    this.setData({ recognizing: true, ocrError: '' })
    try {
      const { text, fields } = await store.recognize(this.doc.id, job)
      if (this.ocrJob !== job) return
      const suggestions = intake.suggestions(fields)
      // 有效结果直接覆盖表单。未返回的字段和内容相同的人工值保持原样。
      const changes = {}
      for (const { key, value } of suggestions) {
        if (this.data.form[key] !== value) changes[key] = value
      }
      this.setData({
        recognizedText: text, showText: false, suggestions,
        orgMissing: !suggestions.some(item => item.key === 'org')
      })
      if (Object.keys(changes).length || (suggestions.length && !this.data.visitMode)) {
        this.update(changes, 'ocr')
      }
    } catch (error) {
      if (this.ocrJob === job) this.setData({ ocrError: error.message || '识别失败，可手工整理。' })
    } finally {
      if (this.ocrJob === job) {
        this.ocrJob = null
        this.setData({ recognizing: false })
      }
    }
  },

  cancelRecognition() {
    if (!this.ocrJob) return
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
      const doc = await store.saveDoc({
        id: this.doc.id, ...this.data.form, status: 'ok', visitMode: this.data.visitMode
      })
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
