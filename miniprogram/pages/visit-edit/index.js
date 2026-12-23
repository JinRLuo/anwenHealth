const store = require('../../services/store')
const { onShareAppMessage } = require('../../services/share')
const { today, isDate } = require('../../services/dates')
const { showDetail, notify } = require('../../services/navigation')
const { collectTags } = require('../../services/timeline')

Page({
  onShareAppMessage,
  data: {
    visit: { org: '', dept: '', kind: '门诊', start: '', end: '', time: '', tags: [], note: '' },
    kinds: store.visitKinds, tagOptions: [], tagInput: '', today: '', error: '', missing: false
  },

  onLoad(options) {
    this.pick = options.pick === '1'
    try {
      const saved = options.id ? store.getVisit(options.id) : null
      if (options.id && !saved) throw new Error('未找到就诊。')
      const visit = saved
        ? { ...saved, note: saved.note || '', tags: Array.isArray(saved.tags) ? [...saved.tags] : [] }
        : { ...this.data.visit, tags: [] }
      if (options.id) wx.setNavigationBarTitle({ title: '编辑就诊' })
      else if (isDate(options.date)) visit.start = options.date
      let existing = []
      try { existing = collectTags(store.listVisits()) } catch (_) {}
      this.tagPool = Array.from(new Set([...existing, ...visit.tags]))
      this.setData({ today: today(), visit, tagOptions: this.buildTagOptions(visit.tags), tagInput: '' })
    } catch (_) {
      this.setData({ missing: true })
    }
  },

  buildTagOptions(tags) {
    return (this.tagPool || []).map(name => ({ name, selected: tags.includes(name) }))
  },

  update(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ ['visit.' + field]: e.detail.value, error: '' })
  },

  kind(e) {
    this.setData({ 'visit.kind': e.currentTarget.dataset.value, error: '' })
  },

  clear(e) {
    this.setData({ ['visit.' + e.currentTarget.dataset.field]: '', error: '' })
  },

  toggleTag(e) {
    const name = e.currentTarget.dataset.tag
    const current = this.data.visit.tags || []
    let tags
    if (current.includes(name)) {
      tags = current.filter(item => item !== name)
    } else {
      if (current.length >= 10) {
        this.setData({ error: '单次就诊最多关联 10 个标签。' })
        return
      }
      tags = [...current, name]
    }
    this.setData({ 'visit.tags': tags, tagOptions: this.buildTagOptions(tags), error: '' })
  },

  inputTag(e) {
    this.setData({ tagInput: e.detail.value, error: '' })
  },

  addTag() {
    const name = (this.data.tagInput || '').trim()
    if (!name) return true
    if (name.length > 20) {
      this.setData({ error: '每个标签最多 20 个字符。' })
      return false
    }
    const current = this.data.visit.tags || []
    if (current.includes(name)) {
      this.setData({ tagInput: '', error: '' })
      return true
    }
    if (current.length >= 10) {
      this.setData({ error: '单次就诊最多关联 10 个标签。' })
      return false
    }
    if (!this.tagPool) this.tagPool = []
    if (!this.tagPool.includes(name)) this.tagPool.push(name)
    const tags = [...current, name]
    this.setData({ 'visit.tags': tags, tagOptions: this.buildTagOptions(tags), tagInput: '', error: '' })
    return true
  },

  async save() {
    if (this.saving) return
    if ((this.data.tagInput || '').trim() && !this.addTag()) return
    const input = { ...this.data.visit, tags: [...(this.data.visit.tags || [])] }
    if (input.kind === '住院') input.time = ''
    else input.end = ''
    this.saving = true
    try {
      const visit = await store.saveVisit(input)
      if (this.pick) {
        this.getOpenerEventChannel().emit('picked', visit)
        wx.navigateBack()
      } else if (input.id) {
        wx.navigateBack()
      } else {
        showDetail('visit', visit.id, true)
      }
    } catch (error) {
      this.saving = false
      this.setData({ error: error.message })
    }
  },

  remove() {
    const id = this.data.visit.id
    const linked = store.listDocs().filter(doc => doc.visitId === id)
    const trashed = store.trashDocs().filter(doc => doc.visitId === id)
    const run = async docsMode => {
      try {
        if (store.cloud) wx.showLoading({ title: '删除中…', mask: true })
        await store.removeVisit(id, docsMode)
        wx.navigateBack({ delta: 2, fail: () => wx.switchTab({ url: '/pages/home/index' }) })
      } catch (error) {
        notify(error)
      } finally {
        if (store.cloud) wx.hideLoading()
      }
    }
    if (!linked.length) {
      wx.showModal({
        title: '删除这次就诊？',
        content: '删除后无法恢复。',
        confirmText: '删除', confirmColor: '#b63f34',
        success: result => { if (result.confirm) run(trashed.length ? 'todo' : undefined) }
      })
      return
    }
    wx.showModal({
      title: '删除这次就诊？',
      content: '本次就诊关联了 ' + linked.length + ' 份资料，删除后就诊记录无法恢复。',
      confirmText: '继续删除', confirmColor: '#b63f34',
      success: result => {
        if (!result.confirm) return
        wx.showModal({
          title: '是否将关联资料一起删除？',
          content: '选「一起删除」会将关联资料移入最近删除；选「仅删就诊」会保留资料并转为待整理。',
          confirmText: '一起删除', confirmColor: '#b63f34',
          cancelText: '仅删就诊',
          success: choice => {
            if (choice.confirm) run('delete')
            else if (choice.cancel) run('todo')
          }
        })
      }
    })
  },

  cancel() { wx.navigateBack() }
})
