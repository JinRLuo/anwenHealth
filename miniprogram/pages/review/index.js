const store = require('../../services/store')
const { today } = require('../../services/dates')
const { showDetail, notify } = require('../../services/navigation')
const { open } = require('../../services/preview')
const ocr = require('../../services/ocr')
const intake = require('../../services/intake')

Page({
  data: {
    ready: false, editing: false, error: '', imagePath: '', name: '',
    types: intake.docTypes, typeIndex: 0, unspecified: intake.unspecified,
    form: {}, visitOptions: [], confirmed: false, autoFields: {}, autoCount: 0,
    recognizing: false, ocrStage: '', recognizedText: '', showText: false, suggestions: [], ocrError: ''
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
      this.typeChosen = editing || !!doc.typeChosen || (doc.type !== '其他' && !autoFields.type)
      this.setData({
        ready: true, editing, name: doc.name, form, today: today(),
        autoFields, autoCount: Object.keys(autoFields).length,
        imagePath: doc.ext === 'pdf' ? '' : store.pathFor(doc),
        typeIndex: intake.docTypes.indexOf(doc.type),
        visitOptions: ['暂不关联', ...this.visits.map(intake.visitLabel)],
        ...intake.reviewContext(form, this.visits)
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
    if (this.data.editing || !this.dirty) return
    try {
      store.saveDoc({
        id: this.doc.id, ...this.data.form, status: 'todo',
        autoKeys: Object.keys(this.data.autoFields), typeChosen: this.typeChosen
      })
      this.dirty = false
    } catch (error) {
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
    const patch = { confirmed: false, error: '' }
    const autoFields = { ...this.data.autoFields }
    for (const key of Object.keys(changes)) {
      patch['form.' + key] = form[key]
      if (source === 'ocr') autoFields[key] = true
      else delete autoFields[key]
    }
    patch.autoFields = autoFields
    patch.autoCount = Object.keys(autoFields).length
    if ('type' in changes) patch.typeIndex = intake.docTypes.indexOf(form.type)
    if ('org' in changes || 'date' in changes || 'visitId' in changes) {
      Object.assign(patch, intake.reviewContext(form, this.visits))
    }
    if (this.fields) patch.suggestions = intake.suggestions(this.fields, form, this.typeChosen)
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
    const visit = this.visits[Number(event.detail.value) - 1]
    this.update({ visitId: visit ? visit.id : '' })
  },

  useCandidate() {
    if (this.data.candidateId) this.update({ visitId: this.data.candidateId })
  },

  useVisitFields() {
    const { form, visitIndex } = this.data
    const visit = this.visits[visitIndex - 1]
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
          this.setData({ visitOptions: ['暂不关联', ...this.visits.map(intake.visitLabel)] })
          this.update({ visitId: visit.id })
        }
      },
      fail: () => notify(new Error('无法打开就诊记录，请先保存资料。'))
    })
  },

  async recognize() {
    if (this.data.recognizing || !this.data.imagePath) return
    const job = this.ocrJob = {}
    this.setData({ recognizing: true, ocrStage: '准备识别', ocrError: '' })
    try {
      const { text, fields } = await ocr.recognize(this.data.imagePath, this, stage => {
        if (this.ocrJob === job) this.setData({ ocrStage: stage })
      })
      if (this.ocrJob !== job) return
      this.fields = fields
      const suggestions = intake.suggestions(fields, this.data.form, this.typeChosen)
      // 按回调到达时的表单填空，保留等待期间的手动修改。
      const changes = {}
      if (!this.data.editing) {
        for (const item of suggestions) {
          if (item.fillable) changes[item.key] = item.value
        }
      }
      this.setData({ recognizedText: text, suggestions, showText: false })
      if (Object.keys(changes).length) this.update(changes, 'ocr')
    } catch (error) {
      if (this.ocrJob === job) this.setData({ ocrError: error.message || '识别失败，可手工整理。' })
    } finally {
      if (this.ocrJob === job) {
        this.ocrJob = null
        this.setData({ recognizing: false, ocrStage: '' })
      }
    }
  },

  cancelRecognition() {
    if (!this.ocrJob) return
    this.ocrJob = null
    if (!this.closed) this.setData({ recognizing: false, ocrStage: '' })
    ocr.cancel(this)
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

  useField(event) {
    const item = this.data.suggestions[event.currentTarget.dataset.index]
    if (item && item.fillable) this.update({ [item.key]: item.value })
  },

  confirm(event) {
    this.setData({ confirmed: !!event.detail.value.length, error: '' })
  },

  later() {
    if (this.data.editing) {
      wx.navigateBack()
      return
    }
    this.saveDraft()
    if (this.dirty) return
    const pages = getCurrentPages()
    if (pages.length > 1) wx.navigateBack()
    else wx.redirectTo({ url: '/pages/queue/index' })
    wx.showToast({ icon: 'none', title: '已存入待整理' })
  },

  finish() {
    if (this.saving) return
    if (!this.data.confirmed) {
      return notify(new Error('请对照原件核对后勾选确认。'))
    }
    try {
      this.saving = true
      const doc = store.saveDoc({ id: this.doc.id, ...this.data.form, status: 'ok' })
      this.dirty = false
      showDetail('document', doc.id, true)
    } catch (error) {
      this.saving = false
      notify(error)
    }
  }
})
